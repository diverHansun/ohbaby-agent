use super::*;

fn command(script: &str) -> Exec {
    let root = std::env::temp_dir().canonicalize().unwrap();
    Exec {
        cwd: root.clone(),
        root,
        file: "/bin/sh".into(),
        args: vec!["-c".into(), script.into()],
        env: HashMap::new(),
    }
}

#[tokio::test]
async fn stdin_is_eof_and_environment_deltas_are_per_command() {
    let mut a = command(r#"read ignored || printf '%s' "${HOME-unset}:${EMPTY-unset}:$VALUE""#);
    a.env.insert("HOME".into(), None);
    a.env.insert("EMPTY".into(), Some(String::new()));
    a.env.insert("VALUE".into(), Some("a".into()));
    let mut b = command("printf '%s' \"$VALUE\"");
    b.env.insert("VALUE".into(), Some("b".into()));
    let (child_a, _a) = platform::spawn(&mut a.command().unwrap()).unwrap();
    let (child_b, _b) = platform::spawn(&mut b.command().unwrap()).unwrap();
    let (out_a, out_b) = tokio::join!(child_a.wait_with_output(), child_b.wait_with_output());
    assert_eq!(out_a.unwrap().stdout, b"unset::a");
    assert_eq!(out_b.unwrap().stdout, b"b");
}

#[test]
fn cwd_must_resolve_inside_the_authorized_directory() {
    let root = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let mut input = command("exit 0");
    input.root = root.path().to_owned();
    input.cwd = input.root.join("link");
    std::os::unix::fs::symlink(outside.path(), &input.cwd).unwrap();
    assert_eq!(input.command().unwrap_err().code, "EACCES");
}

#[tokio::test]
async fn exit_cleans_background_group_even_if_pipes_closed_or_term_ignored() {
    let mut b = command("exec sleep 5").command().unwrap();
    let (mut other, mut other_group) = platform::spawn(&mut b).unwrap();
    for script in ["sleep 5 &", "trap '' TERM; sleep 5 >/dev/null 2>&1 &"] {
        let (mut child, mut group) =
            platform::spawn(&mut command(script).command().unwrap()).unwrap();
        let status = child.wait().await.unwrap();
        assert_eq!(status.code(), Some(0));
        assert_eq!(finish_group(&mut group).await, (true, true));
        assert!(other.try_wait().unwrap().is_none());
    }
    platform::terminate_main(&mut other);
    assert_eq!(
        platform::signal(&other.wait().await.unwrap()),
        Some("SIGTERM")
    );
    assert_eq!(finish_group(&mut other_group).await, (true, false));
}

#[tokio::test]
async fn waiting_for_output_capacity_does_not_consume_the_pipe_drain_deadline() {
    let (ctx, mut frames) = Request::test_channel();
    let bytes = vec![b'a'; 64 * 1024];
    let (_, cleanup) = watch::channel(true);
    let (complete, ()) = tokio::join!(
        read_output(&ctx, bytes.as_slice(), tokio::io::empty(), cleanup),
        async {
            sleep(DRAIN + Duration::from_millis(50)).await;
            for _ in 0..2 {
                assert!(
                    timeout(Duration::from_secs(1), frames.recv())
                        .await
                        .unwrap()
                        .is_some()
                );
            }
        }
    );
    assert!(complete);
}
