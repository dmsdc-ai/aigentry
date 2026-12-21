//! Contract cases for the internal JSON Lines engine.
//!
//! Case ids C01..C17 map to the staged feature specs:
//!   A03-N/B/X (missing vs null vs empty array, Korean + order, version),
//!   A08-X     (no original payload in any error),
//!   B06-N/B/X (chunked frames, single settlement per request, truncated line).
//! Every case is measured against the same fixture style, so the Red run and
//! the Green run are comparable case by case.

use aigentry_runtime::serve;
use serde_json::Value;
use std::cell::RefCell;
use std::io::{BufReader, Read};

/// A reader that hands out the bytes in the given chunk sizes, so a frame can
/// be split at any byte — including between the bytes of one Korean character.
struct Chunked {
    data: Vec<u8>,
    chunks: Vec<usize>,
    pos: usize,
    next: usize,
}

impl Read for Chunked {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if self.pos >= self.data.len() {
            return Ok(0);
        }
        let want = if self.next < self.chunks.len() {
            self.chunks[self.next]
        } else {
            self.data.len() - self.pos
        };
        self.next += 1;
        let n = want.min(buf.len()).min(self.data.len() - self.pos);
        buf[..n].copy_from_slice(&self.data[self.pos..self.pos + n]);
        self.pos += n;
        Ok(n)
    }
}

#[derive(Default)]
struct Log {
    /// every `dispatch` invocation, as (op, payload)
    calls: Vec<(String, Value)>,
    /// executions of the echo handler body
    echoes: usize,
}

struct Run {
    out: String,
    log: Log,
}

impl Run {
    /// Response objects, in the order they were written.
    fn responses(&self) -> Vec<Value> {
        self.out
            .lines()
            .filter(|l| !l.trim().is_empty())
            .map(|l| {
                serde_json::from_str(l).unwrap_or_else(|e| panic!("non-JSON output {l:?}: {e}"))
            })
            .collect()
    }

    fn error_of(&self, i: usize) -> String {
        let r = &self.responses()[i];
        assert!(
            r.get("result").is_none(),
            "response {i} must not settle with a result: {r}"
        );
        r.get("error")
            .and_then(Value::as_str)
            .unwrap_or_else(|| panic!("response {i} has no error: {r}"))
            .to_string()
    }

    fn result_of(&self, i: usize) -> Value {
        let r = &self.responses()[i];
        assert!(
            r.get("error").is_none(),
            "response {i} unexpectedly failed: {r}"
        );
        r.get("result")
            .unwrap_or_else(|| panic!("response {i} has no result: {r}"))
            .clone()
    }
}

fn run_chunked(input: &str, chunks: Vec<usize>) -> Run {
    let log = RefCell::new(Log::default());
    let reader = BufReader::new(Chunked {
        data: input.as_bytes().to_vec(),
        chunks,
        pos: 0,
        next: 0,
    });
    let mut out: Vec<u8> = Vec::new();
    serve(reader, &mut out, |op, payload| {
        log.borrow_mut()
            .calls
            .push((op.to_string(), payload.clone()));
        match op {
            "echo" => {
                log.borrow_mut().echoes += 1;
                Ok(payload.clone())
            }
            _ => Err("unknown_op"),
        }
    })
    .expect("serve must not fail on an in-memory stream");
    Run {
        out: String::from_utf8(out).expect("output must be UTF-8"),
        log: log.into_inner(),
    }
}

fn run(input: &str) -> Run {
    run_chunked(input, vec![])
}

// ---------------------------------------------------------------- C01 .. C02

#[test]
fn c01_single_object_echo() {
    let r = run("{\"version\":1,\"id\":\"a\",\"op\":\"echo\",\"payload\":{\"k\":\"v\"}}\n");
    assert_eq!(r.responses().len(), 1);
    assert_eq!(r.responses()[0]["version"], 1);
    assert_eq!(r.responses()[0]["id"], "a");
    assert_eq!(r.result_of(0), serde_json::json!({"k": "v"}));
    assert_eq!(r.log.echoes, 1);
}

#[test]
fn c02_two_frames_settle_in_order() {
    let r = run(concat!(
        "{\"version\":1,\"id\":\"a\",\"op\":\"echo\",\"payload\":1}\n",
        "{\"version\":1,\"id\":\"b\",\"op\":\"echo\",\"payload\":2}\n"
    ));
    let rs = r.responses();
    let ids: Vec<&str> = rs.iter().map(|v| v["id"].as_str().unwrap()).collect();
    assert_eq!(ids, vec!["a", "b"]);
    assert_eq!(r.result_of(0), 1);
    assert_eq!(r.result_of(1), 2);
}

// ---------------------------------------------------------------- C03 (B06-N)

#[test]
fn c03_korean_frame_split_between_bytes_then_next_frame() {
    let input = concat!(
        "{\"version\":1,\"id\":\"ko\",\"op\":\"echo\",\"payload\":\"한글 제목\"}\n",
        "{\"version\":1,\"id\":\"next\",\"op\":\"echo\",\"payload\":[]}\n"
    );
    // 42 lands inside the first multi-byte character of "한글 제목".
    let head = input.find('한').unwrap();
    let r = run_chunked(input, vec![head + 1, 1, 1, 7, usize::MAX]);
    let rs = r.responses();
    assert_eq!(rs.len(), 2, "two whole objects, in order: {:?}", r.out);
    assert_eq!(rs[0]["id"], "ko");
    assert_eq!(r.result_of(0), "한글 제목");
    assert_eq!(rs[1]["id"], "next");
    assert_eq!(r.result_of(1), serde_json::json!([]));
}

// ---------------------------------------------------------------- C04 .. C05 (B06-X)

#[test]
fn c04_truncated_final_line_is_not_a_success() {
    let r = run(concat!(
        "{\"version\":1,\"id\":\"a\",\"op\":\"echo\",\"payload\":1}\n",
        "{\"version\":1,\"id\":\"b\",\"op\":\"echo\",\"payload\":2}" // no newline
    ));
    assert_eq!(r.responses().len(), 2);
    assert_eq!(r.result_of(0), 1);
    assert_eq!(r.error_of(1), "incomplete_final_line");
    assert_eq!(
        r.log.echoes, 1,
        "the unterminated frame must not reach the handler"
    );
}

#[test]
fn c05_truncated_json_is_rejected_before_the_handler() {
    let r = run("{\"version\":1,\"id\":\"b\",\"op\":\"echo\",\"payl");
    assert_eq!(r.error_of(0), "incomplete_final_line");
    assert!(
        r.log.calls.is_empty(),
        "dispatch must not be called: {:?}",
        r.log.calls
    );
}

// ---------------------------------------------------------------- C06 (B06-B)

#[test]
fn c06_duplicate_request_id_settles_once() {
    let r = run(concat!(
        "{\"version\":1,\"id\":\"dup\",\"op\":\"echo\",\"payload\":\"first\"}\n",
        "{\"version\":1,\"id\":\"dup\",\"op\":\"echo\",\"payload\":\"second\"}\n"
    ));
    assert_eq!(r.responses().len(), 2);
    assert_eq!(r.result_of(0), "first");
    assert_eq!(r.error_of(1), "duplicate_id");
    assert_eq!(r.responses()[1]["id"], "dup");
    assert_eq!(r.log.echoes, 1, "the repeat must not execute a second time");
}

// ---------------------------------------------------------------- C07 .. C10 (A03-X, shape)

#[test]
fn c07_unknown_version_is_rejected_before_the_handler() {
    let r = run("{\"version\":2,\"id\":\"v\",\"op\":\"echo\",\"payload\":\"x\"}\n");
    assert_eq!(r.error_of(0), "unsupported_version");
    assert_eq!(r.responses()[0]["id"], "v");
    assert!(
        r.log.calls.is_empty(),
        "dispatch must not be called: {:?}",
        r.log.calls
    );
}

#[test]
fn c08_unknown_op_never_runs_a_handler_body() {
    let r = run("{\"version\":1,\"id\":\"o\",\"op\":\"drop\",\"payload\":\"x\"}\n");
    assert_eq!(r.error_of(0), "unknown_op");
    assert_eq!(r.log.echoes, 0);
}

#[test]
fn c09_invalid_shape_is_rejected_before_the_handler() {
    for line in [
        "{\"version\":1,\"op\":\"echo\",\"payload\":1}", // id missing
        "{\"version\":1,\"id\":\"\",\"op\":\"echo\",\"payload\":1}", // id empty
        "{\"version\":1,\"id\":7,\"op\":\"echo\",\"payload\":1}", // id not a string
        "{\"version\":1,\"id\":\"a\",\"payload\":1}",    // op missing
        "{\"version\":1,\"id\":\"a\",\"op\":3,\"payload\":1}", // op not a string
        "{\"id\":\"a\",\"op\":\"echo\",\"payload\":1}",  // version missing
        "{\"version\":\"1\",\"id\":\"a\",\"op\":\"echo\",\"payload\":1}", // version not a number
        "{\"version\":1,\"id\":\"a\",\"op\":\"echo\"}",  // payload omitted
    ] {
        let r = run(&format!("{line}\n"));
        assert_eq!(r.error_of(0), "invalid_request", "for {line}");
        assert!(
            r.log.calls.is_empty(),
            "dispatch called for {line}: {:?}",
            r.log.calls
        );
    }
}

#[test]
fn c10_non_object_line_is_rejected_before_the_handler() {
    for line in ["[1,2]", "\"a\"", "7", "null", "{"] {
        let r = run(&format!("{line}\n"));
        let e = r.error_of(0);
        assert!(
            e == "invalid_request" || e == "invalid_json",
            "unexpected category {e} for {line}"
        );
        assert!(r.log.calls.is_empty(), "dispatch called for {line}");
    }
}

// ---------------------------------------------------------------- C11 .. C13 (A03-N/B)

#[test]
fn c11_missing_payload_differs_from_null_payload() {
    let missing = run("{\"version\":1,\"id\":\"m\",\"op\":\"echo\"}\n");
    let null = run("{\"version\":1,\"id\":\"n\",\"op\":\"echo\",\"payload\":null}\n");
    assert_eq!(missing.error_of(0), "invalid_request");
    assert_eq!(missing.log.echoes, 0);
    assert_eq!(null.result_of(0), Value::Null);
    assert_eq!(null.log.echoes, 1);
    assert_ne!(
        missing.responses()[0].get("result"),
        null.responses()[0].get("result"),
        "an omitted payload and an explicit null must not collapse into one default"
    );
}

#[test]
fn c12_empty_array_payload_is_its_own_value() {
    let r = run(concat!(
        "{\"version\":1,\"id\":\"e\",\"op\":\"echo\",\"payload\":[]}\n",
        "{\"version\":1,\"id\":\"n\",\"op\":\"echo\",\"payload\":null}\n",
        "{\"version\":1,\"id\":\"o\",\"op\":\"echo\",\"payload\":{}}\n"
    ));
    assert_eq!(r.result_of(0), serde_json::json!([]));
    assert_eq!(r.result_of(1), Value::Null);
    assert_eq!(r.result_of(2), serde_json::json!({}));
    assert_ne!(r.result_of(0), r.result_of(1));
    assert_ne!(r.result_of(0), r.result_of(2));
}

#[test]
fn c13_large_integer_keeps_its_exact_digits() {
    // Node's JSON.parse renders this as 9007199254740992 (characterized in char/CH.txt).
    let r = run(
        "{\"version\":1,\"id\":\"big\",\"op\":\"echo\",\"payload\":{\"n\":9007199254740993}}\n",
    );
    assert_eq!(r.result_of(0)["n"].to_string(), "9007199254740993");
    assert!(
        r.out.contains("9007199254740993"),
        "the written frame must carry the exact digits: {}",
        r.out
    );
}

// ---------------------------------------------------------------- C14 (A08-X)

#[test]
fn c14_errors_never_carry_the_original_payload() {
    let secret = "SECRET-dummy-aaaaaaaaaaaa";
    let lines = [
        format!("{{\"version\":2,\"id\":\"s1\",\"op\":\"echo\",\"payload\":\"{secret}\"}}"),
        format!("{{\"version\":1,\"id\":\"s2\",\"op\":\"nope\",\"payload\":\"{secret}\"}}"),
        format!("{{\"version\":1,\"op\":\"echo\",\"payload\":\"{secret}\"}}"),
        format!("{{\"version\":1,\"id\":\"s4\",\"op\":\"echo\",\"payload\":\"{secret}"),
    ];
    for line in lines {
        let r = run(&format!("{line}\n"));
        let _ = r.error_of(0);
        assert!(
            !r.out.contains(secret) && !r.out.contains("SECRET"),
            "error frame leaked the original payload: {}",
            r.out
        );
    }
}

// ---------------------------------------------------------------- C15 .. C17

#[test]
fn c15_blank_lines_produce_no_response() {
    let r = run(concat!(
        "\n",
        "{\"version\":1,\"id\":\"a\",\"op\":\"echo\",\"payload\":1}\n",
        "\n",
        "   \n",
        "{\"version\":1,\"id\":\"b\",\"op\":\"echo\",\"payload\":2}\n",
        "\n"
    ));
    assert_eq!(r.responses().len(), 2, "{}", r.out);
    assert_eq!(r.responses()[0]["id"], "a");
    assert_eq!(r.responses()[1]["id"], "b");
}

#[test]
fn c16_handler_failure_becomes_a_stable_category_on_the_same_id() {
    let log = RefCell::new(0usize);
    let mut out: Vec<u8> = Vec::new();
    serve(
        "{\"version\":1,\"id\":\"h\",\"op\":\"echo\",\"payload\":\"x\"}\n".as_bytes(),
        &mut out,
        |_op, _payload| {
            *log.borrow_mut() += 1;
            Err("not_supported")
        },
    )
    .unwrap();
    let v: Value = serde_json::from_str(String::from_utf8(out).unwrap().trim()).unwrap();
    assert_eq!(v["version"], 1);
    assert_eq!(v["id"], "h");
    assert_eq!(v["error"], "not_supported");
    assert!(v.get("result").is_none());
    assert_eq!(log.into_inner(), 1);
}

// --------------------------------------------- R1: regression after refactor

/// The op table moved out of `main` so it can be checked without a process.
/// Same frames as C01/C08, driven through the shipped `route` instead of a
/// test double, which is what the binary wires into `serve`.
#[test]
fn r1_shipped_route_settles_the_same_frames_as_the_test_double() {
    let mut out: Vec<u8> = Vec::new();
    serve(
        concat!(
            "{\"version\":1,\"id\":\"a\",\"op\":\"echo\",\"payload\":{\"k\":\"v\"}}\n",
            "{\"version\":1,\"id\":\"b\",\"op\":\"drop\",\"payload\":\"x\"}\n"
        )
        .as_bytes(),
        &mut out,
        aigentry_runtime::route,
    )
    .unwrap();
    let text = String::from_utf8(out).unwrap();
    let rs: Vec<Value> = text
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(rs.len(), 2);
    assert_eq!(
        rs[0],
        serde_json::json!({"version":1,"id":"a","result":{"k":"v"}})
    );
    assert_eq!(
        rs[1],
        serde_json::json!({"version":1,"id":"b","error":"unknown_op"})
    );
}

#[test]
fn c17_korean_and_array_order_survive_the_round_trip() {
    let r = run(
        "{\"version\":1,\"id\":\"k\",\"op\":\"echo\",\"payload\":{\"제목\":\"한글 제목\",\"tags\":[\"가\",\"나\",\"다\"],\"empty\":[]}}\n",
    );
    let got = r.result_of(0);
    assert_eq!(got["제목"], "한글 제목");
    assert_eq!(got["tags"], serde_json::json!(["가", "나", "다"]));
    assert_eq!(got["empty"], serde_json::json!([]));
}
