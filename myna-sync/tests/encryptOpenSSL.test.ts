import { strict as assert } from "assert";
import {
  decryptArrayBuffer,
  decryptBase32ToString,
  decryptBase64urlToString,
  encryptArrayBuffer,
  encryptStringToBase32,
  encryptStringToBase64url,
  getSizeFromEncToOrig,
  getSizeFromOrigToEnc,
} from "../src/encryptOpenSSL";
import { base64ToBase64url, bufferToArrayBuffer } from "../src/misc";

describe("Encryption OpenSSL tests", () => {
  beforeEach(() => {
    global.window = {
      crypto: require("crypto").webcrypto,
    } as any;
  });

  it("should encrypt string", async () => {
    const k = "dkjdhkfhdkjgsdklxxd";
    const password = "hey";
    assert.notEqual(await encryptStringToBase32(k, password), k);
  });

  it("should encrypt string and return different results each time", async () => {
    const k = "dkjdhkfhdkjgsdklxxd";
    const password = "hey";
    const res1 = await encryptStringToBase32(k, password);
    const res2 = await encryptStringToBase32(k, password);
    assert.notEqual(res1, res2);
  });

  it("should raise error using different password", async () => {
    const k = "secret text";
    const password = "hey";
    const password2 = "hey2";
    const enc = await encryptStringToBase32(k, password);
    await assert.rejects(decryptBase32ToString(enc, password2));
  });

  it("should encrypt and decrypt string (base32) and get the same result returned", async () => {
    const k = "jfkkjkjbce7983ycdeknkkjckooAIUHIDIBIE((*BII)njD/d/dd/d/sjxhux";
    const password = "hfiuibec989###oiu982bj1`";
    const enc = await encryptStringToBase32(k, password);
    const dec = await decryptBase32ToString(enc, password);
    assert.equal(dec, k);
  });

  it("should encrypt and decrypt filename (base64url) and get the same result returned", async () => {
    const k = "folder/sub folder/你好世界 note.md";
    const password = "hfiuibec989###oiu982bj1`";
    const enc = await encryptStringToBase64url(k, password);
    assert.notEqual(enc, k);
    const dec = await decryptBase64urlToString(enc, password);
    assert.equal(dec, k);
  });

  it("should encrypt text file and get the same result as openssl", async () => {
    const fileContent = "A secret text 你好世界\n";
    const password = "somepassword";
    const saltHex = "8302F586FAB491EC";
    const enc = await encryptStringToBase64url(
      fileContent,
      password,
      undefined,
      saltHex
    );

    // two command returns same result:
    // cat ./sometext.txt | openssl enc -p -aes-256-cbc -S 8302F586FAB491EC -pbkdf2 -iter 20000 -base64 -pass pass:somepassword
    // openssl enc -p -aes-256-cbc -S 8302F586FAB491EC -pbkdf2 -iter 20000 -base64 -pass pass:somepassword -in ./sometext.txt
    const opensslBase64Res =
      "U2FsdGVkX1+DAvWG+rSR7BPXMnlvSSVGMdjsx7kE1CTH+28P+yAZRdDGgFWMGkMd";
    const opensslBase64urlRes = base64ToBase64url(opensslBase64Res);

    assert.equal(enc, opensslBase64urlRes);
  });

  it("should encrypt binary buffer and get the same result as openssl", async () => {
    const rawBytes = Uint8Array.from({ length: 256 }, (_, i) => i);
    const fileArrBuf = bufferToArrayBuffer(rawBytes);
    const password = "somepassword";
    const saltHex = "8302F586FAB491EC";
    const enc = await encryptArrayBuffer(
      fileArrBuf,
      password,
      undefined,
      saltHex
    );

    // Salted__ + salt (8302F586FAB491EC) + OpenSSL AES-256-CBC PBKDF2 (iter=20000) ciphertext
    const expectedPrefixAndSalt = Buffer.concat([
      Buffer.from("Salted__", "utf8"),
      Buffer.from(saltHex, "hex"),
    ]);
    const expectedCiphertext = Buffer.from(
      "WwrfxCdLHR0crh38hyY4hDJAKuhoSDfpk/ebCEnI7tNlfKwdSxhtoGw0nQZ1YkroziWj0v9jMRlk8xzMNyg98Bld/DeSZaYhgFlJY3BmRPp6mq7EWCaqFZBQ+qibzIU2jkBCRyvbSRaQrE3MKjyxWGaBmEAhqw6dlD6Hf2xK/ysUIxabc5uw+fNx2UiYzKtBzPiHDOOh3KaPD7DLInwQ5Rj4irJtxEhBuIb0/Odpd0pMVzQ97INo0ux4BLiodF3fadNOAAydqOApgzZkyyVOWMntjBHe8cby4F1Hl06DfyUX2K6P4WtbeYovI0tttyErT6WojluYeG3sHgigoYzIFRj8Dic7R7QwngiCNpxTab4=",
      "base64"
    );
    const opensslBuf = Buffer.concat([
      expectedPrefixAndSalt,
      expectedCiphertext,
    ]);
    assert.ok(Buffer.from(enc).equals(opensslBuf));
  });

  it("should encrypt binary buffer not deterministically", async () => {
    const rawBytes = Uint8Array.from({ length: 256 }, (_, i) => i);
    const fileArrBuf = bufferToArrayBuffer(rawBytes);
    const password = "somepassword";
    const res1 = await encryptArrayBuffer(fileArrBuf, password);
    const res2 = await encryptArrayBuffer(fileArrBuf, password);

    assert.ok(!Buffer.from(res1).equals(Buffer.from(res2)));
  });

  it("should decrypt binary buffer and get the original bytes back", async () => {
    const rawBytes = Uint8Array.from({ length: 256 }, (_, i) => i);
    const fileArrBuf = bufferToArrayBuffer(rawBytes);
    const password = "somepassword";
    const enc = await encryptArrayBuffer(fileArrBuf, password);
    const dec = await decryptArrayBuffer(enc, password);

    assert.deepEqual(Buffer.from(dec), Buffer.from(fileArrBuf));
  });

  it("should get size from origin to encrypted correctly", () => {
    assert.throws(() => getSizeFromOrigToEnc(-1));
    assert.throws(() => getSizeFromOrigToEnc(0.5));
    assert.equal(getSizeFromOrigToEnc(0), 32);
    assert.equal(getSizeFromOrigToEnc(15), 32);
    assert.equal(getSizeFromOrigToEnc(16), 48);
    assert.equal(getSizeFromOrigToEnc(31), 48);
    assert.equal(getSizeFromOrigToEnc(32), 64);
    assert.equal(getSizeFromOrigToEnc(14787203), 14787232);
  });

  it("should get size from encrypted to origin correctly", () => {
    assert.throws(() => getSizeFromEncToOrig(-1));
    assert.throws(() => getSizeFromEncToOrig(30));

    assert.deepEqual(getSizeFromEncToOrig(32), {
      minSize: 0,
      maxSize: 15,
    });
    assert.deepEqual(getSizeFromEncToOrig(48), {
      minSize: 16,
      maxSize: 31,
    });

    assert.throws(() => getSizeFromEncToOrig(14787231));

    const { minSize, maxSize } = getSizeFromEncToOrig(14787232);
    assert.ok(minSize <= 14787203 && 14787203 <= maxSize);
  });
});
