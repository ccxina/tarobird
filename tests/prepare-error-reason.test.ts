import { expect, it } from "vitest";
import { withChannelProfile } from "../src/core/channel-profile.js";
import { renderCoreUserFacingError } from "../src/core/errors.js";

const systemError = (message: string, code: string) => Object.assign(new Error(message), { code });

it("names the cause of an unclassified prepare failure without leaking the Host's paths", () => {
  const error = systemError("EPERM: operation not permitted, open 'D:\\TaroData\\host\\bots\\b1\\workspace\\My Files\\clip_4610.mp4'", "EPERM");
  for (const profile of ["gateway", "feishu"] as const) {
    const zh = withChannelProfile(profile, () => renderCoreUserFacingError(error, "prepare", "zh"));
    expect(zh).toContain("EPERM: operation not permitted, open 'clip_4610.mp4'");
    expect(zh).toMatch(/^错误：准备这条消息时失败（.+），请稍后重试。$/);
    expect(zh).not.toMatch(/TaroData|workspace|My Files|飞书/);
  }
  const posix = renderCoreUserFacingError(systemError("ENOSPC: no space left on device, write '/var/lib/tarobird/state/input/a b.mp4'", "ENOSPC"), "prepare", "en");
  expect(posix).toBe("Error: failed to prepare this message (ENOSPC: no space left on device, write 'a b.mp4'). Please retry later.");
  const unquoted = renderCoreUserFacingError(new Error("cannot stat /srv/tarobird/.local/state/x/clip.mp4 now"), "prepare", "ja");
  expect(unquoted).toContain("cannot stat clip.mp4 now");
  expect(unquoted).not.toContain("tarobird");
});

it("keeps the reason to one bounded line and falls back when there is none", () => {
  const long = renderCoreUserFacingError(new Error(`${"x".repeat(400)}\nsecond line`), "prepare", "zh");
  expect(long).not.toContain("second line");
  expect(long.length).toBeLessThan(200);
  expect(renderCoreUserFacingError(new Error(""), "prepare", "zh")).toBe("错误：准备这条消息时失败，请稍后重试。");
});

it("no generic App-visible error mentions Feishu or Lark", () => {
  for (const locale of ["zh", "en", "ja"] as const) {
    for (const phase of ["prepare", "tool"] as const) {
      const text = withChannelProfile("gateway", () => renderCoreUserFacingError(new Error(""), phase, locale));
      expect(text).not.toMatch(/飞书|Feishu|Lark/);
    }
  }
});
