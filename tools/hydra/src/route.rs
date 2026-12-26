//! The route tells Iroh *where to try*. Only the pinned endpoint ID identifies the parent.
use anyhow::{Context, Result, ensure};
use iroh::{
    Endpoint, EndpointAddr, EndpointId, RelayMode, RelayUrl,
    address_lookup::{AddrFilter, DnsAddressLookup, PkarrPublisher, PkarrResolver},
    endpoint::{Builder, presets},
};
use std::net::SocketAddr;

#[derive(Clone, Debug)]
pub(crate) enum Route {
    // Legacy configurations (and explicitly local deployments) stay offline from n0.
    Direct(Option<SocketAddr>),
    Relay(RelayUrl),
    Auto,
}

impl Route {
    pub(crate) fn parse(text: &str) -> Result<Self> {
        if text == "auto" {
            return Ok(Self::Auto);
        }
        if let Ok(addr) = text.parse::<SocketAddr>() {
            ensure!(
                addr.port() != 0 && !addr.ip().is_unspecified(),
                "invalid direct address"
            );
            return Ok(Self::Direct(Some(addr)));
        }
        // Accept an origin, never userinfo, tokens, a path or a query. Plain HTTP is
        // only for a test relay bound on this machine.
        let origin = text
            .strip_prefix("https://")
            .or_else(|| text.strip_prefix("http://"))
            .context("expected an HTTPS relay origin, auto or a direct address")?;
        ensure!(
            origin.len() <= 255
                && origin
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'-' | b':'))
                && !origin.ends_with(':'),
            "invalid relay origin"
        );
        let url: RelayUrl = text.parse()?;
        ensure!(
            url.host_str().is_some() && url.port_or_known_default().is_some_and(|p| p > 0),
            "invalid relay host or port"
        );
        ensure!(
            url.scheme() == "https"
                || (origin.starts_with("127.0.0.1:") && url.host_str() == Some("127.0.0.1")),
            "relay requires HTTPS"
        );
        Ok(Self::Relay(url))
    }

    pub(crate) fn parent(distribution: Option<&str>) -> Result<Self> {
        match distribution {
            None => Ok(Self::Direct(None)),
            Some(config) => Self::parse(
                config
                    .split_whitespace()
                    .next()
                    .context("missing Hydra route")?,
            ),
        }
    }

    pub(crate) fn destination(&self, id: EndpointId) -> EndpointAddr {
        let addr = EndpointAddr::new(id);
        match self {
            Self::Direct(Some(ip)) => addr.with_ip_addr(*ip),
            Self::Relay(url) => addr.with_relay_url(url.clone()),
            _ => addr,
        }
    }

    pub(crate) fn builder(&self, bind: &str, parent: bool) -> Result<Builder> {
        let base = Endpoint::builder(presets::Minimal);
        let builder = match self {
            Self::Direct(_) => base.relay_mode(RelayMode::Disabled),
            Self::Relay(url) => base.relay_mode(RelayMode::custom([url.clone()])),
            Self::Auto => {
                let base = base.relay_mode(RelayMode::Default);
                if parent {
                    // Publish only the parent's signed relay location. Do not list local
                    // addresses, agent IDs, slot names or invitations in discovery.
                    base.addr_filter(AddrFilter::relay_only())
                        .address_lookup(PkarrPublisher::n0_dns())
                } else {
                    base.address_lookup(PkarrResolver::n0_dns())
                        .address_lookup(DnsAddressLookup::n0_dns())
                }
            }
        };
        if bind == "relay-only" {
            ensure!(
                !matches!(self, Self::Direct(_)),
                "relay-only needs a relay or auto"
            );
            return Ok(builder.clear_ip_transports());
        }
        let socket = bind.parse::<SocketAddr>()?;
        // Keep Iroh's optional second IP family for wildcard relay deployments.
        // Respect explicit interface/loopback restrictions and direct-only configs.
        let builder = if socket.ip().is_unspecified() && !matches!(self, Self::Direct(_)) {
            builder
        } else {
            builder.clear_ip_transports()
        };
        Ok(builder.bind_addr(socket)?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use iroh::SecretKey;
    use iroh_relay::server::{RelayConfig, Server, ServerConfig};
    use std::{net::Ipv4Addr, time::Duration};
    use tokio::time::timeout;

    #[test]
    fn route_is_not_a_credential_or_a_shell_command() {
        for bad in [
            "http://example.org",
            "https://example.org/path",
            "https://user@host",
            "https://test?key=1",
            "https://host:0",
            "https://host;exit",
            "0.0.0.0:0",
            "auto ",
        ] {
            assert!(Route::parse(bad).is_err());
        }
        let id = SecretKey::generate().public();
        let direct = Route::parse("192.0.2.1:7777").unwrap();
        assert_eq!(direct.destination(id).ip_addrs().count(), 1);
        assert!(direct.builder("relay-only", true).is_err());
        assert_eq!(
            Route::parse("https://relay.example:443")
                .unwrap()
                .destination(id)
                .relay_urls()
                .count(),
            1
        );
        assert_eq!(
            Route::parse("auto").unwrap().destination(id),
            EndpointAddr::new(id)
        );
    }

    #[tokio::test]
    async fn relay_bootstrap_upgrades_to_direct_without_redial() -> Result<()> {
        let mut cfg = ServerConfig::default();
        cfg.relay = Some(RelayConfig::new((Ipv4Addr::LOCALHOST, 0)));
        let relay = Server::spawn(cfg).await?;
        let route = Route::parse(&format!("http://{}", relay.http_addr().unwrap()))?;
        let parent = route
            .builder("127.0.0.1:0", true)?
            .alpns(vec![crate::ALPN.to_vec()])
            .bind()
            .await?;
        let agent = route.builder("127.0.0.1:0", false)?.bind().await?;
        timeout(Duration::from_secs(10), parent.online()).await?;
        let addr = route.destination(parent.id());
        assert_eq!(addr.ip_addrs().count(), 0);
        let (client, server) = timeout(Duration::from_secs(15), async {
            tokio::join!(agent.connect(addr, crate::ALPN), async {
                parent.accept().await.unwrap().await
            })
        })
        .await?;
        let (client, server) = (client?, server?);
        assert_eq!(client.remote_id(), parent.id());
        let mut paths = client.paths_stream();
        timeout(
            Duration::from_secs(15),
            paths.wait_any(|p| p.is_ip() && p.is_selected()),
        )
        .await?
        .context("no selected direct path")?;
        relay.shutdown().await?;
        let mut out = client.open_uni().await?;
        out.write_all(b"still connected").await?;
        out.finish()?;
        let mut input = timeout(Duration::from_secs(5), server.accept_uni()).await??;
        assert_eq!(input.read_to_end(64).await?, b"still connected");
        client.close(0u32.into(), b"done");
        agent.close().await;
        parent.close().await;
        Ok(())
    }
}
