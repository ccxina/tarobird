import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { SCREEN_RTC_FIELD_TRIALS, applyScreenRtcFieldTrials, screenRtcFieldTrials } from '../screen-rtc-trials.mjs';

const OWN = 'WebRTC-ForceSendPlayoutDelay/min_ms:0,max_ms:0/';

function commandLine(initial) {
  const switches = new Map(initial === undefined ? [] : [['force-fieldtrials', initial]]);
  return {
    switches,
    hasSwitch: name => switches.has(name),
    getSwitchValue: name => switches.get(name) ?? '',
    appendSwitch: (name, value) => { switches.set(name, value); },
  };
}

test('the screen trial asks for no playout delay on what this app sends, and leaves what it receives alone', () => {
  assert.deepEqual(SCREEN_RTC_FIELD_TRIALS.map(trial => trial.name), ['WebRTC-ForceSendPlayoutDelay']);
  assert.equal(screenRtcFieldTrials(''), OWN);
  assert.equal(screenRtcFieldTrials(undefined), OWN);
});

test('trials already on the launch command stay, and a screen trial named there keeps its group', () => {
  assert.equal(screenRtcFieldTrials('Other/Enabled/'), `Other/Enabled/${OWN}`);
  assert.equal(screenRtcFieldTrials('Other/Enabled'), `Other/Enabled/${OWN}`, 'the trailing slash is optional');
  assert.equal(
    screenRtcFieldTrials('WebRTC-ForceSendPlayoutDelay/min_ms:40,max_ms:40/'),
    'WebRTC-ForceSendPlayoutDelay/min_ms:40,max_ms:40/',
  );
  assert.equal(
    screenRtcFieldTrials('*WebRTC-ForceSendPlayoutDelay/min_ms:0,max_ms:100/Other/Enabled/'),
    '*WebRTC-ForceSendPlayoutDelay/min_ms:0,max_ms:100/Other/Enabled/',
    'Chromium marks an activated trial with a leading asterisk',
  );
  assert.equal(
    screenRtcFieldTrials('WebRTC-ForcePlayoutDelay/min_ms:0,max_ms:0/'),
    `WebRTC-ForcePlayoutDelay/min_ms:0,max_ms:0/${OWN}`,
    'a receiver trial is only ever there because the launch command asked for it',
  );
});

test('a launch value that is not name/group pairs is left alone', () => {
  for (const value of ['Lonely', 'A/B/C', 'A//', '/B/']) {
    assert.equal(screenRtcFieldTrials(value), undefined, value);
    const line = commandLine(value);
    assert.equal(applyScreenRtcFieldTrials(line), false);
    assert.equal(line.switches.get('force-fieldtrials'), value);
  }
});

test('the switch is written once and applying it again changes nothing', () => {
  const line = commandLine();
  assert.equal(applyScreenRtcFieldTrials(line), true);
  assert.equal(line.switches.get('force-fieldtrials'), OWN);
  assert.equal(applyScreenRtcFieldTrials(line), true);
  assert.equal(line.switches.get('force-fieldtrials'), OWN);
  const launched = commandLine('Other/Enabled/');
  applyScreenRtcFieldTrials(launched);
  assert.equal(launched.switches.get('force-fieldtrials'), `Other/Enabled/${OWN}`);
});

test('the desktop main process applies the trials before it waits for ready', () => {
  const source = readFileSync(new URL('../main.mjs', import.meta.url), 'utf8');
  const applied = source.indexOf('applyScreenRtcFieldTrials(app.commandLine)');
  const ready = source.indexOf('app.whenReady()');
  assert.ok(applied > 0, 'main.mjs applies the screen trials');
  assert.ok(ready > applied, 'before the first app.whenReady()');
});
