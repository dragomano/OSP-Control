//! Resolve one local SQL listener from the active OSPanel module's generated files.

use std::{
    fs,
    net::{IpAddr, SocketAddr},
    path::Path,
};

use super::{DbEngine, db_engine};
use crate::{
    error::CommandError,
    paths::is_valid_module_name,
    update_files::{child, child_dir},
};

pub(super) fn invalid(module: &str) -> CommandError {
    CommandError::new("err.dbEndpoint").with("module", module)
}

// Client groups can have their own port. Only groups read by this server count.
fn server_group(module: &str, group: &str) -> bool {
    let maria = module.starts_with("MariaDB");
    let version = module.split_once('-').map(|(_, version)| version);
    let matches = |name: &str| {
        group == name || group.split_once('-').is_some_and(|(base, v)| base == name && Some(v) == version)
    };
    group == "server"
        || matches("mysqld")
        || (maria && (matches("mariadb") || matches("mariadbd") || group == "client-server"))
}

#[derive(Default)]
struct Listener {
    ip: Option<IpAddr>,
    port: Option<u16>,
}

impl Listener {
    fn read(&mut self, module: &str, text: &str) -> Option<()> {
        let postgres = matches!(db_engine(module)?, DbEngine::Postgres);
        let mut server = postgres;
        for line in text.trim_start_matches('\u{feff}').lines() {
            let line = line.split('#').next()?.trim();
            if line.is_empty() || line.starts_with(';') {
                continue;
            }
            if !postgres && line.starts_with('[') {
                let group = line.split(';').next()?.trim().strip_prefix('[')?.strip_suffix(']')?;
                server = server_group(module, &group.trim().to_ascii_lowercase());
                continue;
            }
            // An included file could override either parameter, even from another group.
            let end = line.find(|c: char| c == '=' || c.is_whitespace()).unwrap_or(line.len());
            let key = line[..end].to_ascii_lowercase().replace('-', "_");
            if key.starts_with("!include")
                || (postgres && matches!(key.as_str(), "include" | "include_dir" | "include_if_exists"))
            {
                return None;
            }
            let bind = if postgres { "listen_addresses" } else { "bind_address" };
            if !server || (key != "port" && key != bind) {
                continue;
            }
            let rest = line[end..].trim_start();
            let value = match rest.strip_prefix('=') {
                Some(value) => value.trim(),
                None if postgres => rest,
                _ => return None,
            };
            let value = match value.chars().next()? {
                quote @ ('\'' | '"') => value[1..].strip_suffix(quote)?.trim(),
                _ => value,
            };
            if key == "port" {
                let port = value.parse::<u16>().ok()?;
                if port == 0 || self.port.replace(port).is_some_and(|previous| previous != port) {
                    return None;
                }
            } else {
                // Never guess an address from a wildcard, a host name or a list of listeners.
                let ip = value.parse::<IpAddr>().ok()?;
                if !ip.is_loopback() || self.ip.replace(ip).is_some_and(|previous| previous != ip) {
                    return None;
                }
            }
        }
        Some(())
    }

    fn address(self) -> Option<SocketAddr> {
        Some(SocketAddr::new(self.ip?, self.port?))
    }
}

pub(crate) fn configured_endpoint(
    root: &Path,
    module: &str,
    profile: &str,
) -> Result<SocketAddr, CommandError> {
    read_endpoint(root, module, profile).ok_or_else(|| invalid(module))
}

fn read_endpoint(root: &Path, module: &str, profile: &str) -> Option<SocketAddr> {
    if !is_valid_module_name(module) || !is_valid_module_name(profile) {
        return None;
    }
    let mut listener = Listener::default();
    let mut read = |dir: &Path, name: &str| {
        let path = child(dir, name).ok()?;
        listener.read(module, &fs::read_to_string(path).ok()?)
    };
    match db_engine(module)? {
        DbEngine::Mysql => {
            let dir = child_dir(&child_dir(root, "modules").ok()?, module).ok()?;
            read(&dir, "my.ini")?;
        }
        DbEngine::Postgres => {
            let data = child_dir(&child_dir(root, "data").ok()?, module).ok()?;
            let dir = child_dir(&data, profile).ok()?;
            read(&dir, "postgresql.conf")?;
            // ALTER SYSTEM writes overrides here, independently of postgresql.conf.
            if dir.join("postgresql.auto.conf").try_exists().ok()? {
                read(&dir, "postgresql.auto.conf")?;
            }
        }
    }
    listener.address()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(module: &str, text: &str) -> Option<SocketAddr> {
        let mut listener = Listener::default();
        listener.read(module, text)?;
        listener.address()
    }

    #[test]
    fn mysql_and_mariadb_use_only_applicable_server_groups() {
        let mysql = "\u{feff}[client]\nport=3306\nbind_address=127.0.0.1\n\
            [mysqld]\nbind-address = '127.0.1.30' # server\n[server]\nport=4306\n\
            [mysqld-8.0]\nport=3307\n[mysqldump]\nport=3308";
        assert_eq!(parse("MySQL-8.4", mysql), Some("127.0.1.30:4306".parse().unwrap()));
        let maria = "[client-server]\nport=4307\n[mariadb-11.4]\nbind_address=\"127.0.1.31\"";
        assert_eq!(parse("MariaDB-11.4", maria), Some("127.0.1.31:4307".parse().unwrap()));
        assert_eq!(parse("MySQL-8.4", maria), None);
    }

    #[test]
    fn listener_requires_an_unambiguous_local_address_and_port() {
        for text in [
            "[client]\nbind_address=127.0.1.30\nport=3306",
            "[client]\nport=3306\n[mysqld]\nbind_address=127.0.1.30",
            "[mysqld]\nport=3306",
            "[mysqld]\nbind_address=127.0.1.30\nport=0",
            "[mysqld]\nbind_address=127.0.1.30\nport=65536",
            "[mysqld]\nbind_address=127.0.1.30\nport=invalid",
            "[mysqld]\nbind_address=127.0.1.30\nport=3306\n[server]\nport=4306",
            "[mysqld]\nbind_address=127.0.1.30\nport=3306\n!include extra.ini",
            "[mysqld]\nbind_address=0.0.0.0\nport=3306",
            "[mysqld]\nbind_address=192.0.2.1\nport=3306",
        ] {
            assert_eq!(parse("MySQL-8.4", text), None, "{text}");
        }
        for value in ["", "*", "::", "localhost,127.0.1.49", "notlocalhost", "127.0.1.49,127.0.1.50"] {
            let text = format!("listen_addresses = '{value}'\nport = 5432");
            assert_eq!(parse("PostgreSQL-17", &text), None, "{text}");
        }
        assert_eq!(
            parse("PostgreSQL-17", "listen_addresses = '::1' # local\nport 5544"),
            Some("[::1]:5544".parse().unwrap())
        );
    }

    #[test]
    fn postgres_checks_only_the_selected_profile_and_rejects_unresolved_overrides() {
        let root = tempfile::tempdir().unwrap();
        let data = root.path().join("data/PostgreSQL-17");
        let profile = data.join("test");
        fs::create_dir_all(&profile).unwrap();
        fs::create_dir(data.join("default")).unwrap();
        let config = "listen_addresses='127.0.1.49'\nport=5544\n";
        fs::write(data.join("default/postgresql.conf"), config).unwrap();
        let resolve = |profile| configured_endpoint(root.path(), "PostgreSQL-17", profile);
        for name in ["test", "", "../default"] {
            assert_eq!(resolve(name).unwrap_err().code, "err.dbEndpoint");
        }
        fs::write(profile.join("postgresql.conf"), config).unwrap();
        let auto = profile.join("postgresql.auto.conf");
        fs::write(&auto, "# generated\nmax_connections=50\n").unwrap();
        assert_eq!(resolve("test").unwrap(), "127.0.1.49:5544".parse().unwrap());
        for value in ["port=5432", "listen_addresses='127.0.0.1'", "include_dir 'conf.d'"] {
            fs::write(&auto, value).unwrap();
            assert_eq!(resolve("test").unwrap_err().code, "err.dbEndpoint");
        }
    }
}
