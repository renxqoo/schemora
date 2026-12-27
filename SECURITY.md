# Security Policy

## Supported Versions

| Version | Supported |
| --- | --- |
| `0.1.x` | Yes |

## Security Scope

Schemora processes untrusted input data and generates build-time JavaScript validators. Security-sensitive areas include:

- **Prototype pollution / untrusted property keys**: Own-property enforcement, `__proto__` / `constructor` / `prototype` handling, and null-prototype error maps.
- **Denial of Service (DoS)**: Catastrophic regex backtracking (ReDoS), stack exhaustion on deeply nested or cyclic inputs, and unbounded allocation during validation or serialization.
- **Code generation safety**: Escaping of literals, property names, and patterns in AOT-emitted modules; preserving the zero-`eval` and zero-`new Function` CSP guarantee across all `dist/*.js` files.
- **JSON injection**: Ensuring `validateStringify` and escape-free string fast paths never emit malformed or injected JSON syntax.

Note that build-time compilation (`schemora` CLI, `schemora/bun-plugin`, `schemora/unplugin`) imports schema modules during the build step. Only compile trusted schema source files.

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues.

Instead, report them privately via one of the following channels:

1. **GitHub Private Vulnerability Reporting** (preferred):  
   https://github.com/renxqoo/schemora/security/advisories/new
2. **Email**: `wangrenren611@gmail.com` with the subject prefix `[SECURITY] schemora: ...`

Please include:
- Affected version and runtime (Node / Bun / browser)
- Minimal reproduction schema and input payload
- Expected vs. actual behavior and security impact

You should receive an acknowledgment within 72 hours. Once confirmed, we will work on a fix, add a permanent regression test, and coordinate disclosure and release notes with you.
