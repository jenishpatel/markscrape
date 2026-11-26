import { validateTargetUrl, SSRFError } from "./security.js";
import assert from "node:assert";

async function runSSRFTests() {
  console.log("==================================================");
  console.log("       RUNNING SSRF & SECURITY FIREWALL TESTS     ");
  console.log("==================================================\n");

  const maliciousUrls = [
    "http://localhost",
    "http://localhost:3001",
    "http://127.0.0.1",
    "http://127.0.0.1:8080/admin",
    "http://0.0.0.0",
    "http://169.254.169.254/latest/meta-data/",
    "http://192.168.1.1",
    "http://10.0.0.5",
    "http://172.16.0.1",
    "file:///etc/passwd",
    "ftp://example.com/file.txt",
    "gopher://127.0.0.1:70",
    "http://user:pass@example.com",
    "http://[::1]/",
    "http://[::1]:3001/admin",
    "http://[::ffff:127.0.0.1]/",
    "http://[::ffff:7f00:1]/",
    "http://[::ffff:169.254.169.254]/latest/meta-data/",
    "http://[fe80::1]/",
    "http://[fc00::1]/",
    "http://[fd12:3456:789a::1]/",
    "http://[64:ff9b::127.0.0.1]/",
    "http://[2002:7f00:0001::]/",
    "http://[2001::1]/",
    "http://[100::1]/",
  ];

  let passed = 0;

  for (const url of maliciousUrls) {
    try {
      await validateTargetUrl(url);
      console.error(`❌ FAILED: Malicious URL was NOT blocked: ${url}`);
      process.exit(1);
    } catch (err: any) {
      assert(err instanceof SSRFError, `Expected SSRFError but got ${err}`);
      console.log(`✓ Correctly blocked: ${url.padEnd(42)} -> Reason: ${err.message}`);
      passed++;
    }
  }

  // Verify legitimate public URL passes (using public IP literal so test works offline too)
  const validUrl = "https://93.184.216.34";
  const parsed = await validateTargetUrl(validUrl);
  assert.strictEqual(parsed.hostname, "93.184.216.34");
  console.log(`\n✓ Legitimate public URL allowed: ${validUrl}`);

  console.log("\n==================================================");
  console.log(`🎉 ALL ${passed + 1} SSRF DEFENSE TESTS PASSED CLEANLY! 🎉`);
  console.log("==================================================");
}

runSSRFTests().catch((err) => {
  console.error("Test error:", err);
  process.exit(1);
});
