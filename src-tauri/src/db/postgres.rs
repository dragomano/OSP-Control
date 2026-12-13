//! Strict psql restores of OSPanel's plain-text pg_dumpall backups.

use crate::error::{CommandError, spawn_failed};
use std::{
    fs::File,
    io::{self, BufRead, BufReader, Read, Write},
    process::{Command, Stdio},
};

// The connected role already exists and cannot drop itself. Omit just those two
// statements in pg_dumpall's role blocks. ALTER ROLE must still restore its settings.
fn stream_dump(mut input: impl BufRead, mut output: impl Write) -> io::Result<()> {
    enum Section {
        Header,
        DropRoles,
        Roles,
    }
    let mut section = Section::Header;
    let mut skipped_drop = false;
    let mut line = Vec::new();
    for number in 1.. {
        line.clear();
        // Stop inspecting on an unrecognised header or an unusually long line.
        let count = input.by_ref().take(65536).read_until(b'\n', &mut line)?;
        if count == 0 {
            return Ok(());
        }
        let text = line.trim_ascii_end();
        let skip = match (number, &section, text) {
            (1, _, b"--") | (2, _, b"-- PostgreSQL database cluster dump") => false,
            _ if number <= 2 || !line.ends_with(b"\n") => break,
            (_, _, b"" | b"--") => false,
            (_, Section::Header, b"-- Drop roles") => {
                section = Section::DropRoles;
                false
            }
            (_, Section::Header | Section::DropRoles, b"-- Roles") => {
                section = Section::Roles;
                false
            }
            (_, Section::DropRoles, b"DROP ROLE IF EXISTS postgres;" | b"DROP ROLE postgres;")
                if !skipped_drop =>
            {
                skipped_drop = true;
                true
            }
            (_, Section::Roles, b"CREATE ROLE postgres;") => {
                output.write_all(b"\n")?;
                io::copy(&mut input, &mut output)?;
                return Ok(());
            }
            (_, Section::Header, _) if text.starts_with(b"-- PostgreSQL database dump") => break,
            (_, Section::Header, _)
                if text.starts_with(b"-- ")
                    || text.starts_with(b"\\restrict ")
                    || text.starts_with(b"SET ")
                    || text.starts_with(b"DROP DATABASE ")
                    || text.starts_with(b"DROP TABLESPACE ") =>
            {
                false
            }
            (_, Section::DropRoles, _) if text.starts_with(b"DROP ROLE ") && text.ends_with(b";") => false,
            (_, Section::Roles, _)
                if (text.starts_with(b"CREATE ROLE ")
                    || text.starts_with(b"ALTER ROLE ")
                    || text.starts_with(b"COMMENT ON ROLE ")
                    || text.starts_with(b"SECURITY LABEL "))
                    && text.ends_with(b";") =>
            {
                false
            }
            _ => break,
        };
        // Preserve source line numbers for psql diagnostics.
        output.write_all(if skip { b"\n" } else { &line })?;
    }
    output.write_all(&line)?;
    io::copy(&mut input, &mut output)?;
    Ok(())
}

fn partial_error(safety_id: &str, stderr: &[u8]) -> CommandError {
    // VERBOSITY=verbose includes SQLSTATE even on older psql versions. Avoid
    // returning SQL text, credentials or the localized server message to the UI.
    let diagnostic = String::from_utf8_lossy(stderr);
    let last_message = diagnostic.lines().rev().find_map(|line| line.strip_prefix("psql:<stdin>:"));
    let location = last_message.and_then(|rest| {
        let (number, rest) = rest.split_once(':')?;
        let (_, detail) = rest.split_once(':')?;
        let (state, _) = detail.trim_start().split_once(':')?;
        if state.len() != 5 || !state.bytes().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit()) {
            return None;
        }
        Some((number.parse::<u64>().ok()?, state))
    });
    let error = match location {
        Some((line, state)) => CommandError::new("err.postgresImportPartial")
            .with("line", line.to_string())
            .with("sqlstate", state),
        None => CommandError::new("err.postgresImportInterrupted"),
    };
    error.with("backup", format!("{safety_id}.sql"))
}

fn configure_psql(command: &mut Command) -> &mut Command {
    // pg_dumpall reconnects between databases and cannot run in one transaction.
    command
        .args([
            "--no-psqlrc",
            "--username=postgres",
            "--no-password",
            "--dbname=postgres",
            "--set=ON_ERROR_STOP=on",
            "--set=VERBOSITY=verbose",
            "--file=-",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
}

pub(super) fn restore(mut command: Command, input: File, safety_id: &str) -> Result<(), CommandError> {
    let mut child = configure_psql(&mut command).spawn().map_err(spawn_failed)?;
    let stdin = child.stdin.take().expect("piped psql stdin");
    // Drain stderr concurrently. An early SQL failure can close stdin while
    // the dump is still streaming; prefer the server diagnostic to BrokenPipe.
    std::thread::scope(|scope| {
        let writer = scope.spawn(move || stream_dump(BufReader::new(input), stdin));
        let output = child.wait_with_output();
        let sent = writer.join();
        match output {
            Ok(output) if output.status.success() && matches!(sent, Ok(Ok(()))) => Ok(()),
            Ok(output) if output.status.code() == Some(3) => Err(partial_error(safety_id, &output.stderr)),
            _ => Err(partial_error(safety_id, &[])),
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const HEADER: &[u8] = b"--\r\n-- PostgreSQL database cluster dump\r\n--\r\n\
        \\restrict testkey\r\nSET default_transaction_read_only = off;\r\n";

    #[test]
    fn runs_psql_as_a_script_that_stops_on_the_first_sql_error() {
        let mut command = Command::new("psql.exe");
        configure_psql(&mut command);
        for required in ["--no-psqlrc", "--set=ON_ERROR_STOP=on", "--set=VERBOSITY=verbose", "--file=-"] {
            assert!(command.get_args().any(|arg| arg == required), "missing {required}");
        }
    }

    #[test]
    fn skips_only_the_connected_role_in_the_cluster_header_and_preserves_line_numbers() {
        let roles =
            b"-- Drop roles\r\n--\r\nDROP ROLE IF EXISTS example_role;\r\nDROP ROLE IF EXISTS postgres;\r\n\
            -- Roles\r\n--\r\nCREATE ROLE example_role;\r\nCOMMENT ON ROLE example_role IS 'test';\r\n\
            CREATE ROLE postgres;\r\nALTER ROLE postgres WITH SUPERUSER;\r\n";
        let data = b"-- PostgreSQL database dump\n\\connect exampledb\nCOPY example FROM stdin;\n\
            -- Roles\nCREATE ROLE postgres;\nDROP ROLE IF EXISTS postgres;\n\xff\n\\.\n";
        let input = [HEADER, roles, data].concat();
        let mut output = Vec::new();
        stream_dump(input.as_slice(), &mut output).unwrap();
        let expected = b"-- Drop roles\r\n--\r\nDROP ROLE IF EXISTS example_role;\r\n\n\
            -- Roles\r\n--\r\nCREATE ROLE example_role;\r\nCOMMENT ON ROLE example_role IS 'test';\r\n\
            \nALTER ROLE postgres WITH SUPERUSER;\r\n";
        assert_eq!(output, [HEADER, expected, data].concat());
    }

    #[test]
    fn does_not_suppress_repeated_role_statements() {
        let roles = b"-- Drop roles\nDROP ROLE postgres;\nDROP ROLE postgres;\n\
            -- Roles\nCREATE ROLE postgres;\nCREATE ROLE postgres;\n";
        let mut output = Vec::new();
        stream_dump([HEADER, roles].concat().as_slice(), &mut output).unwrap();
        let expected = b"-- Drop roles\n\nDROP ROLE postgres;\n-- Roles\n\nCREATE ROLE postgres;\n";
        assert_eq!(output, [HEADER, expected].concat());
    }

    #[test]
    fn leaves_plain_scripts_and_database_contents_untouched() {
        for input in [
            b"-- Roles\nCREATE ROLE postgres;\n".to_vec(),
            [HEADER, b"\\connect postgres\n-- Roles\nCREATE ROLE postgres;\n"].concat(),
            [HEADER, b"-- Roles\nDO $$\nCREATE ROLE postgres;\n$$;\n"].concat(),
            [HEADER, b"-- Roles\nCREATE ROLE postgres WITH LOGIN;\n"].concat(),
            [HEADER, &vec![b'x'; 100_000], b"\n-- Roles\nCREATE ROLE postgres;\n"].concat(),
        ] {
            let mut output = Vec::new();
            stream_dump(input.as_slice(), &mut output).unwrap();
            assert_eq!(output, input);
        }
    }

    #[test]
    fn reports_only_the_sqlstate_line_and_safety_copy_without_sql_or_server_messages() {
        let error = partial_error(
            "backup-test",
            b"psql:<stdin>:1: NOTICE:  00000: notice\npsql:<stdin>:42: ERROR:  42P01: example\nLINE 1: SELECT * FROM example;",
        );
        assert_eq!(error.code, "err.postgresImportPartial");
        assert_eq!(error.params["line"], "42");
        assert_eq!(error.params["sqlstate"], "42P01");
        assert_eq!(error.params["backup"], "backup-test.sql");
        assert_eq!(error.params.len(), 3);
        let interrupted = partial_error("backup-test", b"connection lost");
        assert_eq!(interrupted.code, "err.postgresImportInterrupted");
        assert_eq!(interrupted.params.len(), 1);
        let no_state = partial_error(
            "backup-test",
            b"psql:<stdin>:1: NOTICE:  00000: notice\npsql:<stdin>:3: invalid command",
        );
        assert_eq!(no_state.code, "err.postgresImportInterrupted");
    }
}
