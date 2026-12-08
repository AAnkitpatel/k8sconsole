// Writes a Homebrew cask and winget manifests for a release, from the release's SHA256SUMS.txt.
// Usage: node build/scripts/package-manifests.mjs <version> <dir with SHA256SUMS.txt> [out dir, default: same dir]
// Output: k8sconsole.rb (Homebrew cask) and winget/AAnkitpatel.K8sConsole{,.installer,.locale.en-US}.yaml
// They point at the GitHub release assets; submitting them to a tap or to winget-pkgs is a separate, manual step.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const REPO = 'AAnkitpatel/k8sconsole';
const [version, dir, outArg] = process.argv.slice(2);
if (!/^\d+\.\d+\.\d+$/.test(version ?? '') || !dir) {
  console.error('usage: package-manifests.mjs <version> <dir with SHA256SUMS.txt> [out dir]');
  process.exit(2);
}
const out = outArg ?? dir;

function parseSums(text) {
  const m = new Map();
  for (const line of text.split('\n')) {
    const r = /^([0-9a-f]{64})\s+\*?(\S+)$/.exec(line.trim());
    if (r) m.set(r[2], r[1]);
  }
  return m;
}

const sums = parseSums(readFileSync(join(dir, 'SHA256SUMS.txt'), 'utf8'));
const need = (file) => {
  const s = sums.get(file);
  if (!s) throw new Error(`${file} is not in SHA256SUMS.txt`);
  return s;
};
const url = (file) => `https://github.com/${REPO}/releases/download/v${version}/${file}`;

const arm = need(`K8sConsole-${version}-mac-arm64.dmg`);
const intel = need(`K8sConsole-${version}-mac-x64.dmg`);
const cask = `cask "k8sconsole" do
  arch arm: "arm64", intel: "x64"

  version "${version}"
  sha256 arm:   "${arm}",
         intel: "${intel}"

  url "https://github.com/${REPO}/releases/download/v#{version}/K8sConsole-#{version}-mac-#{arch}.dmg"
  name "K8sConsole"
  desc "Agent-free desktop console for Kubernetes and Amazon ECS"
  homepage "https://github.com/${REPO}"

  livecheck do
    url :url
    strategy :github_latest
  end

  depends_on macos: ">= :monterey"

  app "K8sConsole.app"

  zap trash: [
    "~/Library/Application Support/K8sConsole",
    "~/Library/Preferences/io.github.aankitpatel.k8sconsole.plist",
    "~/Library/Saved Application State/io.github.aankitpatel.k8sconsole.savedState",
  ]
end
`;
writeFileSync(join(out, 'k8sconsole.rb'), cask);

const exe = `K8sConsole-${version}-win-x64.exe`;
const id = 'AAnkitpatel.K8sConsole';
const header = (type) => `# yaml-language-server: $schema=https://aka.ms/winget-manifest.${type}.1.9.0.schema.json\n`;
const w = join(out, 'winget');
mkdirSync(w, { recursive: true });
writeFileSync(join(w, `${id}.yaml`), `${header('version')}PackageIdentifier: ${id}\nPackageVersion: ${version}\nDefaultLocale: en-US\nManifestType: version\nManifestVersion: 1.9.0\n`);
writeFileSync(
  join(w, `${id}.installer.yaml`),
  `${header('installer')}PackageIdentifier: ${id}
PackageVersion: ${version}
InstallerType: nullsoft
Scope: user
InstallModes:
  - interactive
  - silent
UpgradeBehavior: install
ReleaseDate: ${new Date().toISOString().slice(0, 10)}
Installers:
  - Architecture: x64
    InstallerUrl: ${url(exe)}
    InstallerSha256: ${need(exe).toUpperCase()}
ManifestType: installer
ManifestVersion: 1.9.0
`,
);
writeFileSync(
  join(w, `${id}.locale.en-US.yaml`),
  `${header('defaultLocale')}PackageIdentifier: ${id}
PackageVersion: ${version}
PackageLocale: en-US
Publisher: Ankit Patel
PublisherUrl: https://github.com/AAnkitpatel
PackageName: K8sConsole
PackageUrl: https://github.com/${REPO}
License: MIT
LicenseUrl: https://github.com/${REPO}/blob/main/LICENSE
ShortDescription: Agent-free desktop console for Kubernetes and Amazon ECS
Description: Graphical client for Kubernetes and Amazon ECS. Live resources and YAML, cluster maps, logs, terminals, monitoring, security and cost views, Helm, add-ons, traffic and an optional AI assistant. Nothing is installed in the cluster.
Tags:
  - kubernetes
  - k8s
  - kubectl
  - ecs
  - aws
  - devops
ReleaseNotesUrl: https://github.com/${REPO}/releases/tag/v${version}
ManifestType: defaultLocale
ManifestVersion: 1.9.0
`,
);
console.log(`Wrote ${join(out, 'k8sconsole.rb')} and ${w}/`);
