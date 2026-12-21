# `runtime/fixtures/credentials-dummy/` — U9's marker values

**There is no credential here.** No real account, token, login, key or
credential path is read, created, presented or contacted anywhere in U9, and
nothing in this directory is a credential store format — it is three marker
values whose only job is to be *findable* in an output that should not contain
them.

- three entries, `dummy-a` / `dummy-b` / `dummy-c`;
- every value is the literal `dummy-*`, asserted by the suite itself;
- no value is longer than 8 bytes.

The point of the shape is case 6. The refusal answers of `credential-gate` are
asserted to contain **no** value from this file: because the values are short,
literal and known, "no output carries a secret" is a check a test can actually
make, instead of a claim about a value nobody can see. Case 10 re-reads the file
and fails if any value ever stops matching `^dummy-`, so a later edit cannot
quietly introduce a real-looking token.

The kernel (`runtime/src/credential_gate.rs`) does not read this directory, and
cannot: its types carry no credential value at all — a credential is
`Credential { rejected }` and nothing else. The fixture is read by the **suite**,
never by the engine.
