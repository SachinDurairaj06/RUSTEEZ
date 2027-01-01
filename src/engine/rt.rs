//! Runtime helpers emitted by RUSTEEZ. They keep Python/JavaScript semantics where Rust's differ.
#![forbid(unsafe_code)]
#![allow(dead_code)]
use std::cmp::Ordering;
use std::hash::Hash;

pub type Dict<K, V> = indexmap::IndexMap<K, V, ahash::RandomState>;
pub type Set<T> = indexmap::IndexSet<T, ahash::RandomState>;

// ---- indexing -------------------------------------------------------------
/// Python index: negative values count from the end.
#[inline(always)]
pub fn idx(i: i64, len: usize) -> usize {
    if i < 0 { (i + len as i64) as usize } else { i as usize }
}
#[inline]
fn clamp(i: i64, len: usize) -> usize {
    if i < 0 { (i + len as i64).max(0) as usize } else { (i as usize).min(len) }
}
/// Bounds of `x[lo:hi]` after Python/JS clamping.
#[inline]
pub fn bounds(lo: Option<i64>, hi: Option<i64>, len: usize) -> std::ops::Range<usize> {
    let a = lo.map_or(0, |v| clamp(v, len));
    a..hi.map_or(len, |v| clamp(v, len)).max(a)
}
/// A JS number used as an index or an array length. JS answers `undefined` or throws for anything but 0, 1, 2…
#[inline(always)]
pub fn at(x: f64) -> usize {
    let i = x as i64; // NaN, infinities and fractions do not survive the round trip
    assert!(i >= 0 && i as f64 == x, "RangeError: {x} is not a valid index or length");
    i as usize
}
/// Python float power. A negative base with a fractional exponent is a complex number there.
pub fn py_pow(a: f64, b: f64) -> f64 {
    assert!(a >= 0.0 || a.is_nan() || b.fract() == 0.0 || b.is_infinite(), "TypeError: a negative number to a fractional power is complex");
    assert!(a != 0.0 || b >= 0.0 || b.is_nan(), "ZeroDivisionError: 0.0 cannot be raised to a negative power");
    let r = a.powf(b);
    assert!(r.is_finite() || !a.is_finite() || !b.is_finite(), "OverflowError: (34, 'Result too large')");
    r
}
#[inline]
pub fn count(n: i64) -> usize { n.max(0) as usize }
pub fn range(a: i64, b: i64, step: i64) -> impl DoubleEndedIterator<Item = i64> {
    assert!(step != 0, "ValueError: range() arg 3 must not be zero");
    let n = if step > 0 { (b - a + step - 1).div_euclid(step) } else { (a - b - step - 1).div_euclid(-step) };
    (0..n.max(0)).map(move |k| a + k * step)
}
pub fn char_at(s: &str, i: i64) -> char {
    let n = if i < 0 { s.chars().count() as i64 + i } else { i };
    usize::try_from(n).ok().and_then(|n| s.chars().nth(n)).expect("IndexError: string index out of range")
}
pub fn py_slice(s: &str, lo: Option<i64>, hi: Option<i64>) -> String {
    let c: Vec<char> = s.chars().collect();
    c[bounds(lo, hi, c.len())].iter().collect()
}
pub fn js_slice(s: &str, lo: Option<i64>, hi: Option<i64>) -> String {
    let u: Vec<u16> = s.encode_utf16().collect();
    utf16(&u[bounds(lo, hi, u.len())])
}
/// Rust strings cannot hold half of a surrogate pair: fail instead of replacing the character.
pub fn utf16(u: &[u16]) -> String { String::from_utf16(u).expect("RangeError: the cut splits a surrogate pair") }
/// Negative bounds count as 0 and reversed bounds are swapped.
pub fn js_substring(s: &str, a: i64, b: i64) -> String { let (a, b) = (a.max(0), b.max(0)); js_slice(s, Some(a.min(b)), Some(a.max(b))) }
pub fn js_char_at(s: &str, i: i64) -> String { if i < 0 { String::new() } else { s.encode_utf16().nth(i as usize).map(|u| unit(u).to_string()).unwrap_or_default() } }
pub fn js_len(s: &str) -> i64 { s.encode_utf16().count() as i64 }
#[inline]
pub fn unit(u: u16) -> char { char::from_u32(u as u32).expect("RangeError: half of a surrogate pair") }

// ---- dictionaries ---------------------------------------------------------
/// `d[k]` slot for a String-keyed dict, allocating the key only on first use.
#[inline]
pub fn slot_str<'a, V: Default>(d: &'a mut Dict<String, V>, k: &str) -> &'a mut V {
    let i = match d.get_index_of(k) { Some(i) => i, None => d.insert_full(k.to_string(), V::default()).0 };
    &mut d[i]
}
#[inline]
pub fn slot<K: Hash + Eq, V: Default>(d: &mut Dict<K, V>, k: K) -> &mut V { d.entry(k).or_default() }
/// Counter.most_common(): count descending, first-seen first.
pub fn most_common<K: Clone>(d: &Dict<K, i64>, n: Option<i64>) -> Vec<(K, i64)> {
    let mut v: Vec<(&K, i64)> = d.iter().map(|(k, c)| (k, *c)).collect();
    v.sort_by(|a, b| b.1.cmp(&a.1));
    v.into_iter().take(n.map_or(usize::MAX, count)).map(|(k, c)| (k.clone(), c)).collect()
}

// ---- integers and floats --------------------------------------------------
#[inline(always)]
pub fn floordiv(a: i64, b: i64) -> i64 {
    assert!(b != 0, "ZeroDivisionError: integer division or modulo by zero");
    let q = a / b;
    if a % b != 0 && (a < 0) != (b < 0) { q - 1 } else { q }
}
#[inline(always)]
pub fn modulo(a: i64, b: i64) -> i64 {
    assert!(b != 0, "ZeroDivisionError: integer division or modulo by zero");
    let r = a % b;
    if r != 0 && (r < 0) != (b < 0) { r + b } else { r }
}
#[inline(always)]
pub fn truediv(a: f64, b: f64) -> f64 {
    assert!(b != 0.0, "ZeroDivisionError: division by zero");
    a / b
}
pub fn fmodulo(a: f64, b: f64) -> f64 {
    assert!(b != 0.0, "ZeroDivisionError: float modulo");
    let r = a % b;
    if r == 0.0 { 0f64.copysign(b) } else if (r < 0.0) != (b < 0.0) { r + b } else { r }
}
/// CPython's float floor division, including its handling of infinities and signed zeros.
pub fn ffloordiv(a: f64, b: f64) -> f64 {
    assert!(b != 0.0, "ZeroDivisionError: float floor division by zero");
    let r = a % b;
    let div = (a - r) / b - if r != 0.0 && (r < 0.0) != (b < 0.0) { 1.0 } else { 0.0 };
    if div == 0.0 { return 0f64.copysign(a / b); }
    let f = div.floor();
    if div - f > 0.5 { f + 1.0 } else { f }
}
#[inline]
pub fn shl(a: i64, n: i64) -> i64 {
    let r = a.checked_shl(n as u32).filter(|r| r >> n == a);
    r.expect("OverflowError: shift result does not fit in 64 bits")
}
pub fn ipow(a: i64, n: i64) -> i64 {
    assert!(n >= 0, "ValueError: negative integer power");
    a.checked_pow(n as u32).expect("OverflowError: power does not fit in 64 bits")
}
pub fn powmod(a: i64, mut n: i64, m: i64) -> i64 {
    assert!(n >= 0 && m > 0, "ValueError: pow() needs a non-negative exponent and a positive modulus");
    let (m, mut base, mut out) = (m as i128, (a as i128).rem_euclid(m as i128), 1i128 % m as i128);
    while n > 0 { if n & 1 == 1 { out = out * base % m } base = base * base % m; n >>= 1 }
    out as i64
}
/// JS product: numbers beyond 2^53 round like a double does.
#[inline(always)]
pub fn js_mul(a: i64, b: i64) -> i64 {
    match a.checked_mul(b) {
        Some(p) if p.unsigned_abs() <= 1 << 53 => p,
        _ => { let p = a as f64 * b as f64; assert!(p.abs() < 9.2e18, "RangeError: integer product too large"); p as i64 }
    }
}
/// JS ToInt32.
#[inline]
pub fn to_i32(x: f64) -> i32 {
    let i = x as i32;
    if i as f64 == x { i } else if x.is_finite() { x.trunc().rem_euclid(4294967296.0) as u64 as u32 as i32 } else { 0 }
}
#[inline]
pub fn fmax(a: f64, b: f64) -> f64 { if b > a { b } else { a } }
#[inline]
pub fn fmin(a: f64, b: f64) -> f64 { if b < a { b } else { a } }
#[inline]
pub fn js_max(a: f64, b: f64) -> f64 { if a.is_nan() || b.is_nan() { f64::NAN } else { a.max(b) } }
#[inline]
pub fn js_min(a: f64, b: f64) -> f64 { if a.is_nan() || b.is_nan() { f64::NAN } else { a.min(b) } }
/// Integral result of `Math.floor` and friends. Fails loudly where an `i64` cannot hold it.
pub fn js_int(x: f64) -> i64 {
    assert!(x.abs() < 9.2e18, "RangeError: {x} does not fit a 64-bit integer");
    x as i64
}
pub fn js_sign(x: f64) -> f64 { if x == 0.0 || x.is_nan() { x } else { x.signum() } }
/// Math.round: halves go towards +infinity.
#[inline]
pub fn js_round(x: f64) -> f64 { let f = x.floor(); if x - f >= 0.5 { f + 1.0 } else { f } }
pub fn round_to(x: f64, n: i64) -> f64 {
    if !x.is_finite() { return x; }
    if n >= 0 { format!("{:.*}", n as usize, x).parse().unwrap() } else { let p = 10f64.powi(-n as i32); (x / p).round_ties_even() * p }
}
#[inline]
pub fn fcmp(a: f64, b: f64) -> Ordering { a.partial_cmp(&b).unwrap_or(Ordering::Equal) }
/// Comparator result of a JS sort callback.
#[inline]
pub fn ord(x: f64) -> Ordering { x.partial_cmp(&0.0).unwrap_or(Ordering::Equal) }

/// Same compensated summation as CPython 3.12+ `sum()` of floats.
#[derive(Default)]
pub struct FSum { s: f64, c: f64 }
impl FSum {
    #[inline(always)]
    pub fn add(&mut self, x: f64) {
        let t = self.s + x;
        if self.s.abs() >= x.abs() { self.c += (self.s - t) + x } else { self.c += (x - t) + self.s }
        self.s = t;
    }
    pub fn get(self) -> f64 { if self.c != 0.0 && self.c.is_finite() { self.s + self.c } else { self.s } }
}

pub fn fsum(it: impl Iterator<Item = f64>) -> f64 {
    let mut acc = FSum::default();
    it.for_each(|x| acc.add(x));
    acc.get()
}

// ---- text -----------------------------------------------------------------
/// Python allows single underscores between digits.
fn plain(s: &str) -> std::borrow::Cow<'_, str> {
    let t = s.trim();
    if !t.contains('_') { return t.into(); }
    let b = t.as_bytes();
    let fine = (0..b.len()).all(|i| b[i] != b'_' || (i > 0 && i + 1 < b.len() && b[i - 1].is_ascii_digit() && b[i + 1].is_ascii_digit()));
    if fine { t.replace('_', "").into() } else { "invalid".into() }
}
pub fn parse_int(s: &str) -> i64 {
    plain(s).parse().unwrap_or_else(|_| panic!("ValueError: invalid literal for int() with base 10: '{s}'"))
}
pub fn parse_float(s: &str) -> f64 {
    plain(s).parse().unwrap_or_else(|_| panic!("ValueError: could not convert string to float: '{s}'"))
}
/// JS `Number(text)` for decimal input.
pub fn js_number(s: &str) -> f64 { let t = s.trim(); if t.is_empty() { 0.0 } else { t.parse().unwrap_or(f64::NAN) } }
pub fn js_parse_int(s: &str) -> f64 {
    let t = s.trim_start();
    let (neg, t) = match t.strip_prefix('-') { Some(r) => (true, r), None => (false, t.strip_prefix('+').unwrap_or(t)) };
    let end = t.find(|c: char| !c.is_ascii_digit()).unwrap_or(t.len());
    let v: f64 = t[..end].parse().unwrap_or(f64::NAN);
    if neg { -v } else { v }
}
pub fn js_parse_float(s: &str) -> f64 {
    let t = s.trim_start();
    let mut end = 0;
    for (i, c) in t.char_indices() {
        if !(c.is_ascii_digit() || matches!(c, '.' | 'e' | 'E' | '+' | '-')) { break; }
        if t[..i + 1].parse::<f64>().is_ok() { end = i + 1; }
    }
    t[..end].parse().unwrap_or(f64::NAN)
}
fn exponent(x: f64) -> i32 { format!("{x:e}").rsplit('e').next().unwrap().parse().unwrap() }
/// Python `str(float)`.
pub fn py_float(x: f64) -> String {
    if x.is_nan() { return "nan".into(); }
    if x.is_infinite() { return if x > 0.0 { "inf" } else { "-inf" }.into(); }
    let e = if x == 0.0 { 0 } else { exponent(x) };
    if (-4..16).contains(&e) { return format!("{x:?}"); }
    let s = format!("{x:e}");
    let (m, _) = s.split_once('e').unwrap();
    format!("{m}e{}{:02}", if e < 0 { '-' } else { '+' }, e.abs())
}
/// JS `String(number)`.
pub fn js_num(x: f64) -> String {
    if x.is_nan() { return "NaN".into(); }
    if x.is_infinite() { return if x > 0.0 { "Infinity" } else { "-Infinity" }.into(); }
    if x == 0.0 { return "0".into(); }
    let e = exponent(x);
    if (-6..21).contains(&e) { return format!("{x}"); }
    let s = format!("{x:e}");
    format!("{}e{}{}", s.split_once('e').unwrap().0, if e < 0 { '-' } else { '+' }, e.abs())
}
/// Number.prototype.toFixed: exact ties round away from zero.
pub fn to_fixed(x: f64, n: i64) -> String {
    if !x.is_finite() || x.abs() >= 1e21 { return js_num(x); }
    let n = n as usize;
    let exact = format!("{:.1100}", x.abs());
    let dot = exact.find('.').unwrap();
    let tail = &exact[dot + 1 + n..];
    let out = if tail.starts_with('5') && tail[1..].bytes().all(|b| b == b'0') {
        let bump = format!("{:.*}", n, x.abs() + 10f64.powi(-(n as i32)) / 2.0 * (1.0 + f64::EPSILON * 4.0));
        bump
    } else { format!("{:.*}", n, x.abs()) };
    if x < 0.0 { format!("-{out}") } else { out }
}
/// Thousands separators for a formatted number.
pub fn commas(s: String) -> String {
    let (sign, s) = match s.strip_prefix('-') { Some(r) => ("-", r.to_string()), None => ("", s) };
    let (int, frac) = s.split_once('.').map_or((s.as_str(), None), |(a, b)| (a, Some(b)));
    let mut out = String::from(sign);
    for (i, c) in int.chars().enumerate() {
        if i > 0 && (int.len() - i) % 3 == 0 { out.push(','); }
        out.push(c);
    }
    if let Some(f) = frac { out.push('.'); out.push_str(f); }
    out
}
pub fn splitlines(s: &str) -> Vec<String> {
    let mut v: Vec<String> = s.replace("\r\n", "\n").replace('\r', "\n").split('\n').map(str::to_string).collect();
    if v.last().is_some_and(|x| x.is_empty()) { v.pop(); }
    v
}
pub fn find(s: &str, p: &str) -> i64 { s.find(p).map_or(-1, |b| s[..b].chars().count() as i64) }
pub fn js_index_of(s: &str, p: &str) -> i64 { s.find(p).map_or(-1, |b| js_len(&s[..b])) }
/// `str.split(sep, maxsplit)`; a negative limit means no limit.
pub fn split(s: &str, sep: &str, max: i64) -> Vec<String> {
    assert!(!sep.is_empty(), "ValueError: empty separator");
    s.splitn(if max < 0 { usize::MAX } else { max as usize + 1 }, sep).map(str::to_string).collect()
}
pub fn js_split(s: &str, sep: &str) -> Vec<String> {
    if sep.is_empty() { s.encode_utf16().map(|u| unit(u).to_string()).collect() } else { s.split(sep).map(str::to_string).collect() }
}
pub fn pad(s: &str, width: i64, fill: &str, start: bool) -> String {
    let need = count(width - js_len(s));
    let p: String = fill.chars().cycle().take(if fill.is_empty() { 0 } else { need }).collect();
    if start { p + s } else { s.to_string() + &p }
}
pub fn zfill(s: &str, width: i64) -> String {
    let (sign, digits) = if s.starts_with(['-', '+']) { s.split_at(1) } else { ("", s) };
    format!("{sign}{}{digits}", "0".repeat(count(width - s.chars().count() as i64)))
}
/// str.isupper / str.islower: at least one cased character and none of the other case.
pub fn is_case(s: &str, upper: bool) -> bool {
    let (mut any, mut bad) = (false, false);
    for c in s.chars() { if c.is_uppercase() { any |= upper; bad |= !upper } else if c.is_lowercase() { any |= !upper; bad |= upper } }
    any && !bad
}
pub fn all_chars(s: &str, f: impl Fn(char) -> bool) -> bool { !s.is_empty() && s.chars().all(f) }

// ---- process --------------------------------------------------------------
pub fn read_file(path: &str) -> String {
    let bytes = std::fs::read(path).unwrap_or_else(|e| panic!("FileNotFoundError: {path}: {e}"));
    String::from_utf8(bytes).unwrap_or_else(|e| panic!("UnicodeDecodeError: {path}: {e}"))
}
/// Python text mode: universal newlines.
pub fn read_text(path: &str) -> String { let s = read_file(path); if s.contains('\r') { s.replace("\r\n", "\n").replace('\r', "\n") } else { s } }
pub fn argv() -> Vec<String> { std::env::args().collect() }

/// Python `repr()`, used when containers are printed.
pub trait Repr { fn repr(&self) -> String; }
impl Repr for i64 { fn repr(&self) -> String { self.to_string() } }
impl Repr for f64 { fn repr(&self) -> String { py_float(*self) } }
impl Repr for bool { fn repr(&self) -> String { if *self { "True" } else { "False" }.into() } }
impl Repr for &str { fn repr(&self) -> String { self.to_string().repr() } }
impl Repr for String {
    fn repr(&self) -> String {
        let q = if self.contains('\'') && !self.contains('"') { '"' } else { '\'' };
        let mut out = String::from(q);
        for c in self.chars() {
            match c {
                '\\' => out.push_str("\\\\"), '\n' => out.push_str("\\n"), '\r' => out.push_str("\\r"), '\t' => out.push_str("\\t"),
                c if c == q => { out.push('\\'); out.push(c) }
                c => out.push(c),
            }
        }
        out.push(q);
        out
    }
}
impl Repr for char { fn repr(&self) -> String { self.to_string().repr() } }
impl<T: Repr> Repr for Option<T> { fn repr(&self) -> String { self.as_ref().map_or("None".into(), |x| x.repr()) } }
impl<T: Repr> Repr for Vec<T> { fn repr(&self) -> String { self.as_slice().repr() } }
impl<T: Repr> Repr for [T] { fn repr(&self) -> String { format!("[{}]", self.iter().map(|x| x.repr()).collect::<Vec<_>>().join(", ")) } }
impl<K: Repr, V: Repr> Repr for Dict<K, V> {
    fn repr(&self) -> String { format!("{{{}}}", self.iter().map(|(k, v)| format!("{}: {}", k.repr(), v.repr())).collect::<Vec<_>>().join(", ")) }
}
macro_rules! tuple_repr { ($($t:ident $i:tt),+) => {
    impl<$($t: Repr),+> Repr for ($($t,)+) { fn repr(&self) -> String { format!("({})", [$(self.$i.repr()),+].join(", ")) } }
} }
tuple_repr!(A 0, B 1);
tuple_repr!(A 0, B 1, C 2);
tuple_repr!(A 0, B 1, C 2, D 3);
tuple_repr!(A 0, B 1, C 2, D 3, E 4);

#[cfg(feature = "mimalloc")]
#[global_allocator]
static ALLOC: mimalloc::MiMalloc = mimalloc::MiMalloc;
