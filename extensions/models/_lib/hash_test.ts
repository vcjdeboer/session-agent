import { assertEquals } from "jsr:@std/assert@1";
import { sha256Hex, shortId } from "./hash.ts";

const ABC = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"; // SHA-256("abc")

Deno.test("sha256Hex: text, bytes and a stream give the same standard digest", async () => {
  assertEquals(await sha256Hex("abc"), ABC);
  assertEquals(await sha256Hex(new TextEncoder().encode("abc")), ABC);
  assertEquals(await sha256Hex(new Blob(["abc"]).stream()), ABC);
});

Deno.test("shortId: the first 12 hex characters of the SHA-256", async () => {
  assertEquals(await shortId("abc"), ABC.slice(0, 12));
});
