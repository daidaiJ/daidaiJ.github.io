# Rustmod

> 一个便于快速理解的rust 项目组织示例

- 发布：2025-05-19 · 标签：Rust
- 原文：https://daidaij.github.io/p/rust_mod/ · [Markdown](https://daidaij.github.io/p/rust_mod/index.md)
- 索引：[llms.txt](https://daidaij.github.io/llms.txt) · [全站合集](https://daidaij.github.io/llms-full.txt)

---

## 项目结构
```txt
.
├── Cargo.toml
└── src
    ├── deno
    │   ├── data.rs
    │   └── hello.rs
    ├── deno.rs
    └── main.rs
```
## 主代码示例
首先声明`mod deno;` 表明从 `src/deno.rs` 中导入mod 定义 
```rust
mod deno;
use deno::hello;
use deno::get_data;
fn main() {
    hello("panda");
    print!("data: {}",get_data());
}

```
## 模块示例
这里先声明 `src/deno` 目录下的两个子模块，通过pub use 从当前模块中导出定义的两个函数
**deno.rs**
```rust
mod data;
mod hello;
pub use self::hello::hello;
pub use self::data::get_data;
```
**data.rs**
```rust
pub fn get_data()->&'static str{
    return "data";
}
```
**hello.rs**
```rust
pub fn hello(name:&str){
    println!("Hello ,{}",name);
}
```
## 备注
这里是一个最简单的mod 组织示例，用于快速回忆rust 的代码组织概念
