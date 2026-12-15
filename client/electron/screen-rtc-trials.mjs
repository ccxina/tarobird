// WebRTC field trials the desktop app forces for remote-screen UDP (#747).
//
// A WebRTC receiver holds every frame in its jitter buffer and paces it to the
// display unless the frame says it wants no playout delay. Nothing in the web
// API can say that: `jitterBufferTarget = 0` only lowers the minimum. The
// sender trial below makes this app's screen sender mark each frame with a
// playout delay of 0, which every viewer (App, browser, phone) then honours.
//
// A field trial covers the whole process, so this also marks any other video
// the app sends over WebRTC, such as a camera in a call opened in the built-in
// browser. The matching receiver trial (`WebRTC-ForcePlayoutDelay`) is left
// out on purpose: it would take the jitter buffer away from every video the
// app receives, and a viewer needs it only for a sharing computer that
// predates this change.
// Measured numbers are in docs/client/remote-screen-udp-lan-latency.md.
export const SCREEN_RTC_FIELD_TRIALS = Object.freeze([
  Object.freeze({ name: 'WebRTC-ForceSendPlayoutDelay', group: 'min_ms:0,max_ms:0' }),
]);

const SWITCH = 'force-fieldtrials';

/** Chromium's `--force-fieldtrials` value is `Name/Group/Name/Group/`. Returns
 * its pairs, or undefined when the text is not in that form. */
function parseTrials(value) {
  const parts = String(value ?? '').split('/');
  if (parts.at(-1) === '') parts.pop();
  if (parts.length % 2) return undefined;
  const pairs = [];
  for (let index = 0; index < parts.length; index += 2) {
    const name = parts[index], group = parts[index + 1];
    if (!name || !group) return undefined;
    pairs.push({ name, group });
  }
  return pairs;
}

/** Adds the screen trials to an existing `--force-fieldtrials` value. A trial
 * the launch command already names keeps the launch command's group. Returns
 * undefined when the existing value cannot be read, so it is left alone. */
export function screenRtcFieldTrials(existing, trials = SCREEN_RTC_FIELD_TRIALS) {
  const pairs = parseTrials(existing);
  if (!pairs) return undefined;
  const named = new Set(pairs.map(pair => pair.name.replace(/^\*/, '')));
  for (const trial of trials) if (!named.has(trial.name)) pairs.push(trial);
  return pairs.map(pair => `${pair.name}/${pair.group}/`).join('');
}

/** Must run before Electron's `ready` event: Chromium reads the switch once,
 * when it creates its field trials, and hands the result to every renderer. */
export function applyScreenRtcFieldTrials(commandLine, trials = SCREEN_RTC_FIELD_TRIALS) {
  const value = screenRtcFieldTrials(commandLine.hasSwitch(SWITCH) ? commandLine.getSwitchValue(SWITCH) : '', trials);
  if (value === undefined) return false;
  commandLine.appendSwitch(SWITCH, value);
  return true;
}
