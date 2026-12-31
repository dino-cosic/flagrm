# Java / Spring fixture: `features.new-checkout`

A small Spring Boot 3 library (Maven, Java 21). The flag under removal is
**`features.new-checkout`**, removed as **ON**. `features.dark-mode` is a second
flag that must survive.

```
before/   the code with both flags
after/    golden result of a correct removal
```

`after/` only edits or deletes files of `before/`. It never adds any.
`test/java-verify.test.ts` checks the removal without a toolchain, and
`test/toolchains/java.test.ts` runs it with real Maven and Gradle.
