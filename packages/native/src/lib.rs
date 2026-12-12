#![deny(clippy::all)]
// The #[napi] exports are not built for `cargo test`, so the test profile sees them as dead.
#![cfg_attr(test, allow(dead_code))]

#[cfg(not(target_os = "linux"))]
compile_error!("vajra-core targets Linux only; see packages/sandbox/src/platform.ts");

mod env;
mod envfile;
mod fds;
mod file;
mod path;
mod permissions;
mod process;
mod sandbox;
mod seccomp;
mod secret;
mod trace;

#[macro_use]
extern crate napi_derive;

#[napi]
pub fn version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}
