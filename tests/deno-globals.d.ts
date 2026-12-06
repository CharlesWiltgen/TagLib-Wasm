// Pull the Deno global stub into the test program so `Deno.test` and the
// filesystem APIs type-check in the lint project (taglib-nqtc). The actual
// declarations live in src/global.d.ts, shared with the build graph.
import "../src/global.d.ts";
