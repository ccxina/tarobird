import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile, symlink, readdir, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { DesktopFiles } from '../files.mjs';

async function fixture(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'tarobot-save-test-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, '用户 选择.md'), calls = [];
  const port = new DesktopFiles({}, { dialog: { showSaveDialog: async () => ({ filePath: file, canceled: false }) }, shell: { openPath: async value => { calls.push(value); return ''; }, showItemInFolder: value => calls.push(value) } }, { mark: async () => {} });
  return { root, file, port, calls, call: (name, args) => port.request(name, args, () => true) };
}
test('an incomplete save preserves the existing destination and rejects a false receipt', async t => {
  const f = await fixture(t); await writeFile(f.file, 'old');
  const { token } = await f.call('desktop_save_begin', { name: 'test.md', size: 5 });
  await f.call('desktop_save_write', { token, data: Buffer.from('abc').toString('base64') });
  await assert.rejects(f.call('desktop_save_commit', { token }), /incomplete/);
  assert.equal(await readFile(f.file, 'utf8'), 'old'); assert.deepEqual(await readdir(f.root), ['用户 选择.md']);
});
test('only a completed user-selected file can be opened or revealed; edits keep it, links and non-files revoke it', async t => {
  const f = await fixture(t), bytes = '真实保存的内容';
  const { token } = await f.call('desktop_save_begin', { name: 'test.md', size: Buffer.byteLength(bytes) });
  await f.call('desktop_save_write', { token, data: Buffer.from(bytes).toString('base64') });
  const receipt = await f.call('desktop_save_commit', { token });
  assert.equal(receipt.path, f.file); assert.equal(await readFile(f.file, 'utf8'), bytes);
  await f.call('open_saved_file', { path: f.file }); assert.deepEqual(f.calls, [f.file]);
  await assert.rejects(f.call('open_saved_file', { path: path.join(f.root, 'unknown') }), /not_granted/);
  // Edited in another App (Tauri's path-based scope allowed this too).
  await writeFile(f.file, 'edited afterwards');
  await f.call('reveal_saved_file', { path: f.file }); assert.deepEqual(f.calls, [f.file, f.file]);
  await rm(f.file); await writeFile(path.join(f.root, 'elsewhere'), 'x'); await symlink(path.join(f.root, 'elsewhere'), f.file);
  await assert.rejects(f.call('reveal_saved_file', { path: f.file }), /not_granted/);
  await assert.rejects(f.call('open_saved_file', { path: f.file }), /not_granted/);
  await rm(f.file); await mkdir(f.file);
  await assert.rejects(f.call('open_saved_file', { path: f.file }), /not_granted/);
  assert.deepEqual(f.calls, [f.file, f.file]);
});
test('destination replacement and symlinks cannot widen the save grant', async t => {
  const f = await fixture(t); await writeFile(f.file, 'old');
  const { token } = await f.call('desktop_save_begin', { name: 'test.md', size: 0 });
  await writeFile(f.file, 'concurrent edit');
  await assert.rejects(f.call('desktop_save_commit', { token }), /destination_changed/);
  assert.equal(await readFile(f.file, 'utf8'), 'concurrent edit');
  await rm(f.file); await symlink(path.join(f.root, 'not-granted'), f.file);
  await assert.rejects(f.call('desktop_save_begin', { name: 'test.md', size: 0 }), /not_granted/);
});

test('workspace selection uses one system directory chooser without granting access to saved files', async t => {
  const f = await fixture(t);
  const folder = path.join(f.root, '项目 A');
  await mkdir(folder);
  const options = [];
  f.port.dialog.showOpenDialog = async (parent, args) => {
    assert.equal(parent, f.port.window);
    options.push(args);
    return { canceled: false, filePaths: [folder] };
  };
  await assert.rejects(f.call('desktop_pick_workspace', { defaultPath: folder }), /invalid_desktop_file_args/);
  assert.equal(await f.call('desktop_pick_workspace', {}), folder);
  assert.deepEqual(options, [{ properties: process.platform === 'darwin' ? ['openDirectory', 'createDirectory'] : ['openDirectory'] }]);
  await assert.rejects(f.call('open_saved_file', { path: folder }), /not_granted/);
  f.port.dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [folder] });
  assert.equal(await f.call('desktop_pick_workspace', {}), null);
  f.port.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: ['relative'] });
  await assert.rejects(f.call('desktop_pick_workspace', {}), /invalid_workspace_folder/);
});

test('workspace chooser discards a retired result and always releases the shared dialog lock', async t => {
  const f = await fixture(t);
  let active = true, finish;
  f.port.dialog.showOpenDialog = () => new Promise(resolve => { finish = resolve; });
  const pending = f.port.request('desktop_pick_workspace', {}, () => active);
  await assert.rejects(f.call('desktop_pick_workspace', {}), /busy/);
  await assert.rejects(f.call('desktop_save_begin', { name: 'draft.md', size: 0 }), /busy/);
  active = false;
  finish({ canceled: false, filePaths: [f.root] });
  await assert.rejects(pending, /native_document_retired/);
  f.port.dialog.showOpenDialog = async () => { throw new Error('dialog_failed'); };
  await assert.rejects(f.call('desktop_pick_workspace', {}), /dialog_failed/);
  f.port.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [f.root] });
  assert.equal(await f.call('desktop_pick_workspace', {}), f.root);
});

test('the Windows workspace dialog keeps drive roots, spaces, non-Latin names and network shares intact', async () => {
  for (const folder of ['D:\\', 'D:\\Projects\\开发 空间', '\\\\server\\share\\工作目录']) {
    const dialog = { showOpenDialog: async (_window, options) => {
      assert.deepEqual(options, { properties: ['openDirectory'] });
      return { canceled: false, filePaths: [folder] };
    } };
    const files = new DesktopFiles({}, { dialog }, { platform: 'win32' });
    assert.equal(await files.request('desktop_pick_workspace', {}, () => true), folder);
  }
});
