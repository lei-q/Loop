// Prevents an extra console window on Windows (this app is meant for phones; the desktop build is for development).
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    loop_mobile_lib::run()
}
