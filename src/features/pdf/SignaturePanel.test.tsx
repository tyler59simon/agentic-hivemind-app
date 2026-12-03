// @vitest-environment jsdom
// PDF-3 Stage F: the Signatures panel shows each verdict with its reason, and never a "Valid" that the report did not give.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { PdfSignature, SignatureReport } from "../../lib/pdf";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let reply: () => Promise<SignatureReport>;
const calls: { cmd: string; args: unknown }[] = [];
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args: unknown) => { calls.push({ cmd, args }); return reply(); }),
}));

const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { SignaturePanel } = await import("./SignaturePanel");

const sig = (over: Partial<PdfSignature> = {}): PdfSignature => ({
  index: 1, verdict: "valid", headline: "Valid: signed by Ada, and not changed since", signer: "Ada", signerFrom: "certificate",
  time: "2026-12-03 12:00:00 UTC", timeFrom: "signature", reason: "Approval", location: "Paris", certified: null,
  integrity: { state: "ok", detail: "The signed bytes match the signature." }, trust: { state: "ok", detail: "The chain is trusted." },
  coverage: { whole: true, appendedBytes: 0, changes: [], allowed: true }, notes: ["The signing time is the signer's own clock; no trusted timestamp was checked."], ...over,
});
const report = (signatures: PdfSignature[], over: Partial<SignatureReport> = {}): SignatureReport => ({ engine: "windows-cryptoapi", available: true, signatures, note: null, ...over });

let root: Root | null = null;
async function show(r: SignatureReport | Error, stamp = "sha-1") {
  reply = () => (r instanceof Error ? Promise.reject(r) : Promise.resolve(r));
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => { root!.render(<QueryClientProvider client={new QueryClient()}><SignaturePanel file={{ notebook: "nb-1", path: "Contract.pdf" }} stamp={stamp} onClose={() => {}} /></QueryClientProvider>); });
  for (let i = 0; i < 3; i++) await act(async () => { await new Promise((x) => setTimeout(x, 10)); });
}
const text = () => document.body.textContent ?? "";
beforeEach(() => { calls.length = 0; });
afterEach(async () => { await act(async () => root?.unmount()); root = null; document.body.innerHTML = ""; });

describe("the Signatures panel", () => {
  it("asks for the file's signatures and shows a valid one with its signer, time, reason and checks", async () => {
    await show(report([sig()]));
    expect(calls).toEqual([{ cmd: "pdf_signatures", args: { notebook: "nb-1", path: "Contract.pdf" } }]);
    const card = document.querySelector('section[aria-label="Signature 1"]')!;
    expect(card.querySelector(".pdf-sig-verdict")?.textContent).toBe("Valid");
    expect(card.textContent).toContain("Ada");
    expect(card.textContent).toContain("from the signer's certificate");
    expect(card.textContent).toContain("2026-12-03 12:00:00 UTC");
    expect(card.textContent).toContain("Approval");
    expect(card.textContent).toContain("Passed: The signed bytes match the signature.");
    expect(card.textContent).toContain("Nothing follows the signed bytes.");
    expect(card.textContent).toContain("the signer's own clock");
  });

  it("says intact but not trusted as Unknown, with the reason, and not as Valid", async () => {
    await show(report([sig({
      verdict: "unknown", headline: "Signature intact, signer not trusted: the certificate chain ends at a root that this computer does not trust",
      trust: { state: "failed", detail: "the certificate chain ends at a root that this computer does not trust" },
    })]));
    expect(document.querySelector(".pdf-sig-verdict")?.textContent).toBe("Unknown");
    expect(text()).toContain("Signature intact, signer not trusted");
    expect(text()).toContain("Failed: the certificate chain ends at a root");
    expect(text()).not.toContain("Valid:");
    expect(document.querySelector(".pdf-sig")?.className).toContain("pdf-sig-unknown");
  });

  it("shows changes after signing, and whether the document allows them", async () => {
    const changed = (allowed: boolean | null, certified: 1 | 2 | 3 | null) => sig({
      verdict: "validChanged", headline: "Valid, but changed since signing", certified,
      coverage: { whole: false, appendedBytes: 1234, changes: ["comments or markup added"], allowed },
    });
    await show(report([changed(true, 3)]));
    expect(document.querySelector(".pdf-sig-verdict")?.textContent).toBe("Valid, changed since signing");
    expect(text()).toContain("1,234 bytes follow the signed bytes: comments or markup added. The document allows these changes.");
    expect(text()).toContain("Form filling, signing and comments allowed");
    await act(async () => root?.unmount()); root = null; document.body.innerHTML = "";
    await show(report([changed(false, 2)]));
    expect(text()).toContain("The document does not allow these changes.");
    await act(async () => root?.unmount()); root = null; document.body.innerHTML = "";
    await show(report([changed(false, null)]));
    expect(text()).toContain("The signer did not declare these changes as allowed.");
    await act(async () => root?.unmount()); root = null; document.body.innerHTML = "";
    await show(report([changed(null, null)]));
    expect(text()).toContain("Whether the document allows them could not be told.");
  });

  it("shows an invalid signature, a claimed name and a claimed time as claims", async () => {
    await show(report([sig({
      verdict: "invalid", headline: "Invalid: the digest does not match", signer: "Claimed Name", signerFrom: "signature", time: "2026-12-03 12:00:00 UTC", timeFrom: "claimed",
      integrity: { state: "failed", detail: "the digest does not match" }, trust: { state: "unchecked", detail: "not checked, the signature is not valid" },
    })]));
    expect(document.querySelector(".pdf-sig-verdict")?.textContent).toBe("Invalid");
    expect(text()).toContain("it was not checked against a certificate");
    expect(text()).toContain("claimed in the file, not signed");
    expect(text()).toContain("Not checked: not checked, the signature is not valid");
  });

  it("says when the platform cannot check, and when the file has no signatures", async () => {
    await show(report([sig({ verdict: "unknown", headline: "Not checked: Verification is not available on this platform", integrity: { state: "unchecked", detail: "Verification is not available on this platform" }, trust: { state: "unchecked", detail: "Verification is not available on this platform" } })], { engine: "none", available: false }));
    expect(text()).toContain("This platform has no signature check");
    expect(document.querySelector(".pdf-sig-verdict")?.textContent).toBe("Unknown");
    await act(async () => root?.unmount()); root = null; document.body.innerHTML = "";
    await show(report([], { note: "This PDF has no digital signatures." }));
    expect(text()).toContain("This PDF has no digital signatures.");
    expect(document.querySelector(".pdf-sig")).toBeNull();
  });

  it("shows the error when the command fails", async () => {
    await show(new Error("This PDF is larger than 64 MB, so its signatures are not checked"));
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("larger than 64 MB");
  });
});
