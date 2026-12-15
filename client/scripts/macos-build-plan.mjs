import { releaseConfig } from './desktop-release.mjs';
import { validateGithubRepository } from './desktop-update-manifest.mjs';

const MACOS_RUST_TARGETS = Object.freeze({
  arm64: 'aarch64-apple-darwin',
  x64: 'x86_64-apple-darwin',
});

export function macosBuildPlan({ arch = 'arm64', signedUpdates = true } = {}, env = process.env) {
  const target = MACOS_RUST_TARGETS[arch];
  if (!target) throw new Error('Supported macOS architectures are arm64 and x64');
  const args = ['build', '--target', target, '--bundles', 'app,dmg', '--ci'];
  if (!signedUpdates) return { target, args: [...args, '--no-sign'], updateConfig: undefined };
  const repository = validateGithubRepository(env.TAROBOT_GITHUB_REPOSITORY);
  const clientId = env.TAROBOT_GITHUB_CLIENT_ID;
  if (typeof clientId !== 'string' || !/^[A-Za-z0-9._-]{8,100}$/.test(clientId)) throw new Error('TAROBOT_GITHUB_CLIENT_ID is required for private GitHub updates');
  if (!env.TAURI_SIGNING_PRIVATE_KEY?.trim()) throw new Error('TAURI_SIGNING_PRIVATE_KEY is required for signed update artifacts');
  const updateConfig = releaseConfig(`https://api.github.com/repos/${repository}/releases`, env.TAROBOT_UPDATE_PUBLIC_KEY ?? env.TAROCUB_UPDATE_PUBLIC_KEY ?? '');
  // Private distributions still need a sealed bundle. Ad-hoc sealing does not
  // replace Developer ID or notarization; deployments can supply that identity.
  updateConfig.bundle.macOS = { signingIdentity: env.APPLE_SIGNING_IDENTITY || '-' };
  // The release repository is public: clients check and download without a
  // GitHub sign-in. A private fork sets TAROBOT_GITHUB_PRIVATE=true to keep it.
  updateConfig.plugins['github-updates'] = { repository, clientId, ...(env.TAROBOT_GITHUB_PRIVATE === 'true' ? {} : { public: true }) };
  return { target, args, updateConfig };
}
