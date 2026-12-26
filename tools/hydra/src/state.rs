//! Linux filesystem transaction contract: all parent-side writers take an
//! exclusive flock on a separately opened descriptor of the private state
//! directory **itself** (not a lockfile). Hold it from before examining a slot
//! through invitation publication/rotation, claim, or revocation (including
//! recursive removal). Never replace the state root while it is in use. The
//! daemon uses nonblocking flock; agents retry contention on a fresh link.
//!
//! Slot operations are relative to an open directory, so an old writer that
//! deletes/recreates a slot outside this contract cannot redirect a pending pin
//! to the new slot. Full ordering with management requires the shared lock.
use anyhow::{Context, Result, bail, ensure};
use iroh::SecretKey;
use rustix::{
    fs::{self, AtFlags, Mode, OFlags, RenameFlags},
    io::Errno,
    process::geteuid,
};
use std::{
    fs::{File, Metadata, TryLockError},
    io::{Read, Write},
    os::unix::fs::MetadataExt,
    path::Path,
    time::{Duration, SystemTime},
};
use subtle::ConstantTimeEq;

pub(crate) const TICKET_LEN: usize = 64;
pub(crate) const RESUME: [u8; TICKET_LEN] = [0; TICKET_LEN];
const TTL: Duration = Duration::from_secs(600);
const KEY: &str = "key";
const PUBLIC: &str = "public";
const PEER: &str = "peer";
const INVITE: &str = "invite";
const CLAIM: &str = ".invite.claiming";
const DIR: OFlags = OFlags::RDONLY
    .union(OFlags::DIRECTORY)
    .union(OFlags::NOFOLLOW)
    .union(OFlags::CLOEXEC);
const READ: OFlags = OFlags::RDONLY
    .union(OFlags::NOFOLLOW)
    .union(OFlags::NONBLOCK)
    .union(OFlags::CLOEXEC);

pub(crate) fn slot(buf: &[u8]) -> Result<&str> {
    ensure!(
        buf.len() == 32 && buf.iter().all(u8::is_ascii_hexdigit),
        "bad slot"
    );
    Ok(std::str::from_utf8(buf)?)
}

fn invite_format(buf: &[u8]) -> bool {
    buf.len() == TICKET_LEN && buf.iter().all(u8::is_ascii_hexdigit)
}

fn same_inode(a: &Metadata, b: &Metadata) -> bool {
    (a.dev(), a.ino()) == (b.dev(), b.ino())
}

struct Entry {
    file: File,
    meta: Metadata,
    bytes: Vec<u8>,
}

impl Entry {
    fn same(&self, other: &Self) -> bool {
        same_inode(&self.meta, &other.meta) && self.bytes == other.bytes
    }
}

#[derive(Debug)]
pub(crate) struct State(File);

impl State {
    pub(crate) fn open(path: impl AsRef<Path>) -> Result<Self> {
        Self::private(fs::open(path.as_ref(), DIR, Mode::empty())?.into())
    }

    fn subdir(&self, id: &str) -> Result<Self> {
        Self::private(fs::openat(&self.0, id, DIR, Mode::empty())?.into())
    }

    fn private(file: File) -> Result<Self> {
        let meta = file.metadata()?;
        ensure!(
            meta.uid() == geteuid().as_raw() && meta.mode() & 0o077 == 0,
            "state directory must be owned and private"
        );
        Ok(Self(file))
    }

    pub(crate) fn transaction(&self) -> Result<Transaction<'_>> {
        self.try_transaction()?.context("state busy")
    }

    pub(crate) fn try_transaction(&self) -> Result<Option<Transaction<'_>>> {
        // A dup would share the open-file description and thus the lock.
        let lock = self.subdir(".")?.0;
        match lock.try_lock() {
            Ok(()) => Ok(Some(Transaction {
                root: self,
                _lock: lock,
            })),
            Err(TryLockError::WouldBlock) => Ok(None),
            Err(TryLockError::Error(err)) => Err(err.into()),
        }
    }

    fn read(&self, name: &str, max: usize) -> Result<Option<Entry>> {
        let mut file: File = match fs::openat(&self.0, name, READ, Mode::empty()) {
            Ok(fd) => fd.into(),
            Err(Errno::NOENT) => return Ok(None),
            Err(err) => return Err(err.into()),
        };
        let meta = file.metadata()?;
        ensure!(
            meta.is_file() && meta.uid() == geteuid().as_raw(),
            "invalid state file"
        );
        let mut bytes = Vec::new();
        (&mut file).take(max as u64 + 1).read_to_end(&mut bytes)?;
        ensure!(bytes.len() <= max, "oversize state file");
        Ok(Some(Entry { file, meta, bytes }))
    }

    pub(crate) fn metrics(&self, id: &str) -> Result<Option<(File, u64)>> {
        let dir = self.subdir(slot(id.as_bytes())?)?;
        let peer = dir.read(PEER, 64)?.context("missing peer")?;
        let fd = match fs::openat(&dir.0, "history.v1", READ, Mode::empty()) {
            Ok(fd) => fd,
            Err(Errno::NOENT) => return Ok(None),
            Err(e) => return Err(e.into()),
        };
        let file = File::from(fd);
        check_metrics(&file)?;
        Ok(Some((file, peer.meta.ino())))
    }

    pub(crate) fn distribution(&self) -> Result<Option<String>> {
        Ok(self
            .read("distribution", 4096)?
            .map(|e| String::from_utf8(e.bytes))
            .transpose()?)
    }

    pub(crate) fn config(&self) -> Result<String> {
        Ok(String::from_utf8(
            self.read("parent", 768)?
                .context("missing parent config")?
                .bytes,
        )?)
    }

    pub(crate) fn offer(&self) -> Result<Offer> {
        let entry = self.read(INVITE, TICKET_LEN)?;
        if let Some(entry) = &entry {
            ensure!(invite_format(&entry.bytes), "bad invitation file");
        }
        Ok(Offer(entry))
    }

    pub(crate) fn acknowledge(&self, offer: Offer) -> Result<()> {
        if let Some(entry) = offer.0
            && self
                .read(INVITE, TICKET_LEN)?
                .is_some_and(|current| entry.same(&current))
        {
            // Installers must hold the daemon stopped while replacing an offer.
            self.remove(INVITE)?;
            self.0.sync_all()?;
        }
        Ok(())
    }

    fn remove(&self, name: &str) -> Result<()> {
        match fs::unlinkat(&self.0, name, AtFlags::empty()) {
            Ok(()) | Err(Errno::NOENT) => Ok(()),
            Err(err) => Err(err.into()),
        }
    }

    fn publish(&self, temp: &str, name: &str, bytes: &[u8], replace: bool) -> Result<()> {
        self.remove(temp)?; // Left by a previous interrupted transaction.
        let mut file: File = fs::openat(
            &self.0,
            temp,
            OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::CLOEXEC,
            Mode::RUSR | Mode::WUSR,
        )?
        .into();
        let result = (|| {
            file.write_all(bytes)?;
            file.sync_all()?;
            if replace {
                fs::renameat(&self.0, temp, &self.0, name)?;
            } else {
                self.rename_vacant(temp, name)?;
            }
            self.0.sync_all()?;
            Ok(())
        })();
        if result.is_err() {
            let _ = self.remove(temp);
        }
        result
    }

    fn rename_vacant(&self, from: &str, to: &str) -> std::result::Result<(), Errno> {
        fs::renameat_with(&self.0, from, &self.0, to, RenameFlags::NOREPLACE)
    }

    fn burn(&self, invite: &Entry) -> Result<()> {
        // Verify the exact file moved. A legacy atomic rotator that wins the
        // rename race keeps its ticket unless superseded by another rotation.
        self.remove(CLAIM)?;
        self.rename_vacant(INVITE, CLAIM)?;
        let claimed = self.read(CLAIM, TICKET_LEN);
        let matches = matches!(&claimed, Ok(Some(entry)) if invite.same(entry) && entry.meta.modified().ok() == invite.meta.modified().ok());
        if !matches {
            match self.rename_vacant(CLAIM, INVITE) {
                Ok(()) | Err(Errno::NOENT) => {}
                Err(Errno::EXIST) => self.remove(CLAIM)?,
                Err(err) => return Err(err.into()),
            }
            self.0.sync_all()?;
            bail!("invitation changed");
        }
        // Durably burn before publishing the pin. A crash in this gap
        // fails closed and needs a fresh invitation, not a replay.
        self.remove(CLAIM)?;
        self.0.sync_all()?;
        Ok(())
    }
}

pub(crate) struct Transaction<'a> {
    root: &'a State,
    _lock: File,
}

impl Transaction<'_> {
    // Keep the key's own flock for the daemon lifetime to prevent another
    // daemon racing listener startup or consuming the same agent-side offer.
    pub(crate) fn identity(&self) -> Result<(SecretKey, File)> {
        if self.root.read(KEY, 32)?.is_none() {
            let key = SecretKey::generate();
            self.root.publish(".key.tmp", KEY, &key.to_bytes(), false)?;
        }
        let key = self.root.read(KEY, 32)?.context("missing identity")?;
        ensure!(
            key.meta.mode() & 0o077 == 0 && key.meta.nlink() == 1,
            "identity must be private"
        );
        key.file
            .try_lock()
            .context("daemon already running or cannot lock identity")?;
        // Also covers restart after a successful rename followed by failed fsync.
        key.file.sync_all()?;
        self.root.0.sync_all()?;
        Ok((
            SecretKey::from_bytes(key.bytes.as_slice().try_into()?),
            key.file,
        ))
    }

    pub(crate) fn publish_id(&self, id: &str) -> Result<()> {
        self.root
            .publish(".public.tmp", PUBLIC, id.as_bytes(), true)
    }

    pub(crate) fn admit(&self, id: &str, peer: &str, ticket: &[u8]) -> Result<Pin> {
        let dir = self.root.subdir(slot(id.as_bytes())?)?;
        if let Some(pin) = dir.read(PEER, 64)? {
            ensure!(pin.bytes == peer.as_bytes(), "wrong peer");
            // The same authenticated key may reconnect after a lost ack;
            // neither the original nor a different ticket is claimed again.
            dir.0.sync_all()?;
        } else {
            let invite = dir.read(INVITE, TICKET_LEN)?.context("no invitation")?;
            ensure!(
                invite_format(&invite.bytes) && bool::from(invite.bytes.ct_eq(ticket)),
                "bad invitation"
            );
            ensure!(
                SystemTime::now().duration_since(invite.meta.modified()?)? < TTL,
                "expired invitation"
            );
            dir.burn(&invite)?;
            ensure!(
                same_inode(&dir.0.metadata()?, &self.root.subdir(id)?.0.metadata()?),
                "slot replaced"
            );
            // A new pairing must never inherit an old pin’s counters, even
            // if the filesystem later reuses the same inode.
            dir.remove("history.v1")?;
            dir.publish(".peer.tmp", PEER, peer.as_bytes(), false)?;
        }
        let entry = dir.read(PEER, 64)?.context("missing pin")?;
        ensure!(entry.bytes == peer.as_bytes(), "peer changed");
        let pin = Pin { dir, entry };
        pin.check(self.root, id)?;
        // The slot directory itself may have been created by management just
        // before enrolment. Persist its name as well as the contents.
        self.root.0.sync_all()?;
        Ok(pin)
    }
}

pub(crate) struct Offer(Option<Entry>);

impl Offer {
    pub(crate) fn bytes(&self) -> &[u8] {
        self.0.as_ref().map_or(&RESUME, |entry| &entry.bytes)
    }
}

pub(crate) struct Pin {
    // Hold both descriptors so a delete/recreate can't reuse either inode.
    dir: State,
    entry: Entry,
}

fn check_metrics(file: &File) -> Result<()> {
    let m = file.metadata()?;
    ensure!(
        m.is_file() && m.uid() == geteuid().as_raw() && m.nlink() == 1 && m.mode() & 0o077 == 0,
        "unsafe history file"
    );
    Ok(())
}
impl Pin {
    // This file is not an admission record. Only open in the pinned slot,
    // never via a reconstructed path or the directory of a replacement pin.
    pub(crate) fn metrics(&self, size: u64) -> Result<(File, u64)> {
        let file = File::from(fs::openat(
            &self.dir.0,
            "history.v1",
            OFlags::RDWR | OFlags::CREATE | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK,
            Mode::RUSR | Mode::WUSR,
        )?);
        check_metrics(&file)?;
        if file.metadata()?.len() != size {
            file.set_len(size)?;
        }
        Ok((file, self.entry.meta.ino()))
    }

    pub(crate) fn check(&self, root: &State, id: &str) -> Result<()> {
        let dir = root.subdir(id)?;
        ensure!(
            same_inode(&self.dir.0.metadata()?, &dir.0.metadata()?),
            "slot replaced"
        );
        let current = dir.read(PEER, 64)?.context("pin removed")?;
        ensure!(self.entry.same(&current), "pin changed");
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::{NEXT, SLOT, TICKET, TestDir, mkdir_private};
    use std::{fs, sync::Barrier, thread};

    #[test]
    fn competing_first_use_binds_exactly_one_identity() {
        let tmp = TestDir::new();
        let folder = tmp.slot(TICKET);
        let root = State::open(&tmp.0).unwrap();
        let a = SecretKey::generate().public().to_string();
        let b = SecretKey::generate().public().to_string();
        let start = Barrier::new(2);
        let (won_a, won_b) = thread::scope(|s| {
            let claim = |peer: &str| {
                start.wait();
                // Blocking variant of the same flock in the fixture, so the
                // loser reaches actual ticket verification, not just EAGAIN.
                let fd = root.subdir(".").unwrap().0;
                fd.lock().unwrap();
                let txn = Transaction {
                    root: &root,
                    _lock: fd,
                };
                txn.admit(SLOT, peer, TICKET).is_ok()
            };
            let first = &a;
            let worker = s.spawn(move || claim(first));
            let won_b = claim(&b);
            (worker.join().unwrap(), won_b)
        });
        assert_ne!(won_a, won_b);
        let (winner, loser) = if won_a { (&a, &b) } else { (&b, &a) };
        assert_eq!(fs::read_to_string(folder.join(PEER)).unwrap(), *winner);
        assert!(!folder.join(INVITE).exists());
        let reopened = State::open(&tmp.0).unwrap();
        let txn = reopened.transaction().unwrap();
        assert!(txn.admit(SLOT, winner, &RESUME).is_ok());
        assert!(txn.admit(SLOT, winner, TICKET).is_ok());
        assert!(txn.admit(SLOT, loser, TICKET).is_err());
    }

    #[test]
    fn root_lock_serializes_management_and_legacy_rotation_preserves_successor() {
        let tmp = TestDir::new();
        let folder = tmp.slot(TICKET);
        let root = State::open(&tmp.0).unwrap();
        let lock = File::open(&tmp.0).unwrap();
        lock.lock().unwrap();
        assert!(root.transaction().is_err());
        fs::write(folder.join("next"), NEXT).unwrap();
        let dir = root.subdir(SLOT).unwrap();
        let old = dir.read(INVITE, TICKET_LEN).unwrap().unwrap();
        fs::rename(folder.join("next"), folder.join(INVITE)).unwrap();
        drop(lock);
        let txn = root.transaction().unwrap();
        assert!(dir.burn(&old).is_err()); // Snapshot lost the rename race.
        assert_eq!(fs::read(folder.join(INVITE)).unwrap(), NEXT);
        let peer = SecretKey::generate().public().to_string();
        assert!(txn.admit(SLOT, &peer, TICKET).is_err());
        assert!(txn.admit(SLOT, &peer, NEXT).is_ok());
    }

    #[test]
    fn pin_replacement_invalidates_previous_grant_even_with_same_peer() {
        let tmp = TestDir::new();
        let folder = tmp.slot(TICKET);
        let root = State::open(&tmp.0).unwrap();
        let txn = root.transaction().unwrap();
        let peer = SecretKey::generate().public().to_string();
        let pin = txn.admit(SLOT, &peer, TICKET).unwrap();
        assert!(pin.check(&root, SLOT).is_ok());
        fs::rename(&folder, tmp.0.join("discarded")).unwrap();
        mkdir_private(&folder);
        fs::write(folder.join(PEER), &peer).unwrap();
        assert!(pin.check(&root, SLOT).is_err());
        assert!(txn.admit(SLOT, &peer, &RESUME).is_ok());
    }
}
