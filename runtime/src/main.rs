//! Opt-in offline engine: reads JSON Lines requests on stdin, writes one
//! response object per request on stdout. Holds no state of its own.

use std::io::{self, BufWriter};

fn main() -> io::Result<()> {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let reader = stdin.lock();
    let writer = BufWriter::new(stdout.lock());
    aigentry_runtime::serve(reader, writer, aigentry_runtime::route)
}
