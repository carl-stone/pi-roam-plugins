//! One authenticated Iroh connection per machine. Each QUIC stream carries
//! exactly one pi-env session; a replacement link never replays input.
mod route;
use anyhow::{Result, bail, ensure};
use iroh::{Endpoint, EndpointAddr, EndpointId, SecretKey, endpoint::Connection};
use route::Route;
use std::{
    collections::HashMap,
    env, fs,
    io::{ErrorKind, Write},
    os::unix::fs::{OpenOptionsExt, PermissionsExt},
    path::Path,
    sync::Arc,
    time::Duration,
};
use tokio::{
    io::{self, AsyncReadExt},
    net::{UnixListener, UnixStream},
    sync::{Mutex, Semaphore},
    time::{sleep, timeout},
};

const ALPN: &[u8] = b"rcarmo.hydra/1";
const WAIT: Duration = Duration::from_secs(10);
type Links = Arc<Mutex<HashMap<String, Connection>>>;

fn save(path: &str, data: &[u8]) -> Result<()> {
    let mut f = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)?;
    f.write_all(data)?;
    f.sync_all()?;
    Ok(())
}

fn identity() -> Result<SecretKey> {
    match fs::read("key") {
        Ok(data) => Ok(SecretKey::from_bytes(data.as_slice().try_into()?)),
        Err(e) if e.kind() == ErrorKind::NotFound => {
            let key = SecretKey::generate();
            save("key", &key.to_bytes())?;
            Ok(key)
        }
        Err(e) => Err(e.into()),
    }
}

fn slot(buf: &[u8]) -> Result<&str> {
    ensure!(
        buf.len() == 32 && buf.iter().all(u8::is_ascii_hexdigit),
        "bad slot"
    );
    Ok(std::str::from_utf8(buf)?)
}

// Authorise under the links lock. An invite can only bind a vacant slot.
// A lost ack may present the same invite again, but never a different key.
fn admit(id: &str, peer: &str, ticket: &[u8]) -> Result<()> {
    let pin = format!("{id}/peer");
    let grant = format!("{id}/invite");
    if Path::new(&pin).exists() {
        ensure!(fs::read_to_string(pin)? == peer, "wrong peer");
    } else {
        let file = fs::File::open(&grant)?;
        ensure!(
            file.metadata()?.modified()?.elapsed()? < Duration::from_secs(600),
            "expired"
        );
        ensure!(
            std::io::read_to_string(file)?.as_bytes() == ticket,
            "bad invitation"
        );
        save(&pin, peer.as_bytes())?;
        fs::remove_file(grant)?;
    }
    Ok(())
}

async fn register(conn: Connection, links: Links) -> Result<()> {
    let (mut send, mut recv) = conn.accept_bi().await?;
    let hello = recv.read_to_end(96).await?;
    ensure!(hello.len() == 96, "bad hello");
    let id = slot(&hello[..32])?.to_owned();
    let peer = conn.remote_id().to_string();
    {
        let mut map = links.lock().await;
        admit(&id, &peer, &hello[32..])?;
        if let Some(old) = map.insert(id.clone(), conn.clone()) {
            old.close(0u32.into(), b"replaced");
        }
    }
    send.write_all(b"ok").await?;
    send.finish()?;
    Ok(())
}

async fn bridge(mut local: UnixStream, conn: &Connection) -> Result<()> {
    let (mut send, mut recv) = timeout(WAIT, conn.open_bi()).await??;
    let (mut input, mut output) = local.split();
    tokio::select! {
        r = io::copy(&mut input, &mut send) => { r?; send.finish()?; },
        r = io::copy(&mut recv, &mut output) => { r?; },
    }
    Ok(())
}

async fn open(mut local: UnixStream, links: Links) -> Result<()> {
    let mut buf = [0; 32];
    timeout(WAIT, local.read_exact(&mut buf)).await??;
    let id = slot(&buf)?;
    let conn = links
        .lock()
        .await
        .get(id)
        .cloned()
        .ok_or_else(|| anyhow::anyhow!("offline"))?;
    ensure!(
        fs::read_to_string(format!("{id}/peer"))? == conn.remote_id().to_string(),
        "revoked"
    );
    bridge(local, &conn).await
}

async fn parent(endpoint: Endpoint) -> Result<()> {
    // Do not unlink another running parent's listener.
    if Path::new("connect").exists() {
        match UnixStream::connect("connect").await {
            Err(e) if e.kind() == ErrorKind::ConnectionRefused => fs::remove_file("connect")?,
            _ => bail!("parent socket in use"),
        }
    }
    let socket = UnixListener::bind("connect")?;
    fs::write("public", endpoint.id().to_string())?;
    let links = Links::default();
    let pending = Arc::new(Semaphore::new(32));
    let mut check = tokio::time::interval(Duration::from_secs(1));
    loop {
        tokio::select! {
            Some(incoming) = endpoint.accept() => {
                let Ok(permit) = pending.clone().try_acquire_owned() else {
                    incoming.refuse();
                    continue;
                };
                let links = links.clone();
                tokio::spawn(async move {
                    let _guard = permit;
                    let _ = timeout(WAIT, async { register(incoming.await?, links).await }).await;
                });
            }
            result = socket.accept() => {
                let (local, _) = result?;
                let links = links.clone();
                tokio::spawn(async move { let _ = open(local, links).await; });
            }
            _ = check.tick() => links.lock().await.retain(|id, conn| {
                if conn.close_reason().is_some() {
                    return false;
                }
                let pin = fs::read_to_string(format!("{id}/peer"));
                if !pin.is_ok_and(|key| key == conn.remote_id().to_string()) {
                    conn.close(0u32.into(), b"revoked");
                    return false;
                }
                true
            }),
        }
    }
}

async fn serve(endpoint: &Endpoint, addr: EndpointAddr, id: &str, socket: &str) -> Result<()> {
    let conn = timeout(WAIT, async {
        let conn = endpoint.connect(addr, ALPN).await?;
        let (mut send, mut recv) = conn.open_bi().await?;
        send.write_all(id.as_bytes()).await?;
        match fs::read("invite") {
            Ok(ticket) => send.write_all(&ticket).await?,
            Err(e) if e.kind() == ErrorKind::NotFound => send.write_all(&[0; 64]).await?,
            Err(e) => return Err(e.into()),
        }
        send.finish()?;
        ensure!(recv.read_to_end(2).await? == b"ok", "not admitted");
        if Path::new("invite").exists() {
            fs::remove_file("invite")?;
        }
        Ok::<_, anyhow::Error>(conn)
    })
    .await??;
    let mut sessions = tokio::task::JoinSet::new();
    loop {
        tokio::select! {
            streams = conn.accept_bi() => {
                let (mut send, mut recv) = streams?;
                let service = UnixStream::connect(socket).await?;
                sessions.spawn(async move {
                    let (mut input, mut output) = service.into_split();
                    tokio::select! {
                        _ = io::copy(&mut recv, &mut output) => {},
                        _ = io::copy(&mut input, &mut send) => { let _ = send.finish(); },
                    }
                });
            }
            Some(_) = sessions.join_next() => {},
        }
    }
}
#[tokio::main(worker_threads = 2)]
async fn main() -> Result<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    if args == ["--version"] {
        println!("pi-roam-hydra {}", env!("CARGO_PKG_VERSION"));
        return Ok(());
    }
    let [role, dir, bind, tail @ ..] = args.as_slice() else {
        bail!("pi-roam-hydra parent DIR BIND | agent DIR BIND SOCKET")
    };
    env::set_current_dir(dir)?;
    ensure!(
        fs::metadata(".")?.permissions().mode() & 0o077 == 0,
        "state directory must be private"
    );
    let route = if role == "parent" {
        let distribution = match fs::read_to_string("distribution") {
            Ok(text) => Some(text),
            Err(e) if e.kind() == ErrorKind::NotFound => None,
            Err(e) => return Err(e.into()),
        };
        Route::parent(distribution.as_deref())?
    } else {
        let config = fs::read_to_string("parent")?;
        Route::parse(
            config
                .split_whitespace()
                .nth(1)
                .ok_or_else(|| anyhow::anyhow!("missing route"))?,
        )?
    };
    let endpoint = route
        .builder(bind, role == "parent")?
        .secret_key(identity()?)
        .alpns(if role == "parent" {
            vec![ALPN.to_vec()]
        } else {
            vec![]
        })
        .bind()
        .await?;
    match (role.as_str(), tail) {
        ("parent", []) => parent(endpoint).await,
        ("agent", [socket]) => {
            let config = fs::read_to_string("parent")?;
            let fields: Vec<_> = config.split_whitespace().collect();
            let [peer, _address, id] = fields.as_slice() else {
                bail!("invalid parent file")
            };
            let addr = route.destination(peer.parse::<EndpointId>()?);
            let id = slot(id.as_bytes())?;
            loop {
                if serve(&endpoint, addr.clone(), id, socket).await.is_err() {
                    eprintln!("Hydra: parent disconnected or refused connection; retrying");
                }
                sleep(Duration::from_secs(3)).await;
            }
        }
        _ => bail!("invalid arguments"),
    }
}
