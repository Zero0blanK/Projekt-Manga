//! Outbound policy for requests to public services and sources.

use std::io;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::Arc;

use reqwest::{dns, header, redirect::Policy, Client, ClientBuilder, RequestBuilder, Response};
use url::{Host, Url};

const MAX_REDIRECTS: usize = 5;

pub fn is_disallowed_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_disallowed_v4(v4),
        IpAddr::V6(v6) => is_disallowed_v6(v6),
    }
}

fn is_disallowed_v4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_broadcast()
        || ip.is_unspecified()
        || ip.is_multicast()
        || o[0] == 0
        || (o[0] == 100 && (o[1] & 0b1100_0000) == 64) // CGNAT 100.64.0.0/10
        || (o[0] == 192 && o[1] == 0 && (o[2] == 0 || o[2] == 2))
        || (o[0] == 198 && (o[1] == 18 || o[1] == 19))
        || o[..3] == [198, 51, 100]
        || o[..3] == [203, 0, 113]
        || o[0] >= 240
}

fn is_disallowed_v6(ip: Ipv6Addr) -> bool {
    if let Some(v4) = ip.to_ipv4_mapped() {
        return is_disallowed_v4(v4);
    }
    let segs = ip.segments();
    (segs[0] & 0xe000) != 0x2000
        || segs[0] == 0x2002 // 6to4 can encode an IPv4 destination
        || segs[..2] == [0x2001, 0x0000] // Teredo tunneling
        || segs[..2] == [0x2001, 0x0002] // Benchmarking
        || segs[..2] == [0x2001, 0x0db8] // Documentation
        || (segs[0] == 0x2001 && ((segs[1] & 0xfff0) == 0x0010 || (segs[1] & 0xfff0) == 0x0020)) // ORCHID
}

fn allowed_hostname(host: &str) -> bool {
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    host.contains('.') && !host.ends_with(".localhost") && !host.ends_with(".local")
}

fn check_public_url(url: &Url) -> Result<(), String> {
    match url.scheme() {
        "http" | "https" => {}
        s => return Err(format!("Disallowed protocol: {s}")),
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("Credentials are not allowed in public URLs".into());
    }
    match url.host() {
        Some(Host::Domain(host)) if allowed_hostname(host) => Ok(()),
        Some(Host::Ipv4(ip)) if !is_disallowed_ip(ip.into()) => Ok(()),
        Some(Host::Ipv6(ip)) if !is_disallowed_ip(ip.into()) => Ok(()),
        _ => Err("Blocked private/loopback or invalid host".into()),
    }
}

fn public_addresses(addresses: impl Iterator<Item = SocketAddr>) -> io::Result<Vec<SocketAddr>> {
    let addresses: Vec<_> = addresses.collect();
    if addresses.is_empty()
        || addresses
            .iter()
            .any(|address| is_disallowed_ip(address.ip()))
    {
        return Err(io::Error::other(
            "DNS did not return exclusively public addresses",
        ));
    }
    Ok(addresses)
}

struct PublicResolver;

impl dns::Resolve for PublicResolver {
    fn resolve(&self, name: dns::Name) -> dns::Resolving {
        Box::pin(async move {
            if !allowed_hostname(name.as_str()) {
                return Err(io::Error::other("Blocked local DNS hostname").into());
            }
            let addresses = public_addresses(tokio::net::lookup_host((name.as_str(), 0)).await?)?;
            Ok(Box::new(addresses.into_iter()) as dns::Addrs)
        })
    }
}

pub(crate) fn public_http_builder() -> ClientBuilder {
    Client::builder()
        .no_proxy()
        .referer(false)
        .dns_resolver(Arc::new(PublicResolver))
        .redirect(Policy::none())
}

/// Only for requests which carry no source cookies, API keys or other scoped headers.
pub(crate) fn public_download_builder() -> ClientBuilder {
    public_http_builder().redirect(Policy::custom(|attempt| {
        if attempt.previous().len() > MAX_REDIRECTS {
            return attempt.error("Too many public redirects");
        }
        if let Err(message) = check_public_url(attempt.url()) {
            return attempt.error(message);
        }
        attempt.follow()
    }))
}

pub(crate) fn direct_http_builder() -> ClientBuilder {
    Client::builder().no_proxy().redirect(Policy::none())
}

pub async fn validate_public_http_url(raw: &str) -> Result<Url, String> {
    let parsed = Url::parse(raw).map_err(|error| format!("Invalid URL: {error}"))?;
    check_public_url(&parsed)?;
    Ok(parsed)
}

/// Rebuild each public GET/HEAD hop so scoped headers never cross an origin boundary.
pub(crate) async fn send_public_get(
    client: &Client,
    request: RequestBuilder,
) -> Result<Response, String> {
    let mut request = request.build().map_err(|error| error.to_string())?;
    if !matches!(
        *request.method(),
        reqwest::Method::GET | reqwest::Method::HEAD
    ) {
        return Err("Only public GET and HEAD can follow redirects".into());
    }
    for _ in 0..=MAX_REDIRECTS {
        let url = request.url().clone();
        check_public_url(&url)?;
        let next = request.try_clone().ok_or("Request cannot be redirected")?;
        let response = client
            .execute(next)
            .await
            .map_err(|error| error.to_string())?;
        if !matches!(response.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
            return Ok(response);
        }
        let location = response
            .headers()
            .get(header::LOCATION)
            .and_then(|value| value.to_str().ok())
            .ok_or("Redirect missing Location")?;
        let destination = url.join(location).map_err(|_| "Invalid redirect URL")?;
        check_public_url(&destination)?;
        if destination.origin() != url.origin() {
            request.headers_mut().retain(|name, _| {
                *name == header::USER_AGENT || *name == header::ACCEPT || *name == header::RANGE
            });
        }
        *request.url_mut() = destination;
    }
    Err("Too many public redirects".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn connector_addresses_require_public_answers_only() {
        let public = "1.1.1.1:0".parse::<SocketAddr>().unwrap();
        let private = "127.0.0.1:0".parse::<SocketAddr>().unwrap();
        assert_eq!(
            public_addresses([public].into_iter()).unwrap(),
            vec![public]
        );
        assert!(public_addresses([public, private].into_iter()).is_err());
        assert!(public_addresses(std::iter::empty()).is_err());
        assert!(check_public_url(&Url::parse("https://example.org/").unwrap()).is_ok());
        assert!(check_public_url(&Url::parse("http://localhost./").unwrap()).is_err());
        assert!(check_public_url(&Url::parse("http://[::1]/").unwrap()).is_err());
    }
}
