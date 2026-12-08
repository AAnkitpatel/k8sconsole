# Changelog

All notable changes are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [1.7.0] - 2026-12-03

### Added
- **Add-ons.** One view for the add-ons most clusters run, detected from their custom resources with nothing to configure:
  - **cert-manager:** certificates (expiry, renewal, issuer), issuers and cluster issuers (type and ACME server; Let's Encrypt staging is flagged), certificate requests (approved, denied, stuck), and ACME orders and challenges.
  - **Argo Rollouts:** canary and blue-green rollouts with step, live canary weight and replicas; rollouts waiting for a manual promotion; analysis runs and their metrics.
  - **Gateway API:** gateway classes, gateways (listeners, addresses, attached routes, certificate reference errors) and HTTP, gRPC, TLS, TCP and UDP routes, with whether each parent Gateway accepted them.
  - **KEDA:** scaled objects and jobs (target, min and max, triggers, active, fallback, paused) and trigger authentication (credential sources by name only; values are never read).
  - Broken references are called out: a route to a Service or Gateway that does not exist, a rollout whose canary Service is missing, a ScaledObject whose target is gone, a certificate whose issuer is missing.
  - Each object links to its YAML and to related objects. Read-only.
- **Traffic.** Live request rates, 5xx error rates and p95 latency between workloads, drawn as a graph and listed as a table, from Istio (`istio_requests_total`) or Cilium Hubble (flow and HTTP metrics, including dropped flows). The data is read from Prometheus through the existing integration, so nothing is installed. Refreshes every 10 seconds over a 1 m, 5 m, 15 m or 1 h window.
- **More Linux packages and package-manager manifests.** Releases now include an **.rpm** (Fedora 39+, RHEL 9+, openSUSE) and an **AppImage** (any x86-64 distribution), each installed and tested in a clean container like the .deb. They also include a Homebrew cask (`k8sconsole.rb`) and winget manifests.
- Assistant and MCP tools `addons_status` and `service_traffic`.
- Keyboard shortcuts `g e` (Add-ons) and `g r` (Traffic).

### Changed
- The Linux window identifies itself as `k8sconsole.desktop`, so desktops group it with its launcher (including on Wayland).

### Fixed
- **Smaller macOS and Windows downloads.** The installers also packed the build's own dependencies (about 60 MB that the app never loads), because the packager fell back to the repository's `node_modules`. The app archive now contains only the app, as in the .deb, and the build fails if that ever changes.

## [1.6.0] - 2026-12-03

### Added
- **Upgrade Impact.** Choose a newer Kubernetes version and see what would break: manifests and tools that still write removed API versions, Helm releases whose stored manifests use them (Helm cannot upgrade or roll those back), clients the API server has counted calling deprecated APIs, kubelets outside the supported version skew, and CRDs whose stored versions are no longer served. It also shows the upgrade path one minor version at a time. Helm release payloads are decoded in the background process and only object identities are kept.
- **Network Path.** Checks whether NetworkPolicies allow traffic from a pod to another pod or to every backend of a Service, on a port and protocol. It follows Kubernetes semantics (pod and namespace selectors, IP blocks with exceptions, named ports and port ranges) and names the policy and rule that allows the traffic, or the policies that block it. Verified against the policy enforcement of a real cluster.
- **Vulnerabilities by vulnerability and by fix.** The Image Vulnerabilities view can group results by CVE (every image and workload it affects) or by package upgrade (which upgrade fixes the most, weighted by severity and images).
- **Prometheus and OpenCost (optional).** When the cluster runs Prometheus, Monitor shows up to 7 days of CPU, memory, top consumers and restarts. When it runs OpenCost, the Cost view shows its actual allocation by namespace, controller or node. Both are found automatically and queried read-only through the Kubernetes API server's service proxy; nothing is installed and no extra network access is needed.
- **MCP write endpoint (optional).** A second MCP address with its own token adds `scale_workload`, `restart_workload`, `set_image`, `cordon_node`, `trigger_cronjob` and `apply_manifest`. Every call is dry-run on the server first, then shown in the app for you to approve or deny; unanswered requests are denied after two minutes. The read-only endpoint is unchanged.
- **AI Assistant through Claude Code.** The assistant can run through your Claude Code installation with your own Claude login, with no API key in K8sConsole. Claude Code gets only K8sConsole's tools through a private, per-conversation endpoint; its shell, file and web tools and your hooks are switched off, and conversations are not saved to its history.
- Assistant and MCP tools `upgrade_impact`, `network_path`, `prometheus_query` and `opencost_allocation`.
- Keyboard shortcuts `g u` (Upgrade Impact) and `g n` (Network Path).

## [1.5.0] - 2026-12-03

### Added
- **Issues.** One ranked queue of what is broken right now, with one row per root object (pods are grouped under their Deployment, StatefulSet, DaemonSet or CronJob). It covers crash loops, image pull and container config errors, OOM kills, unschedulable, stuck and not-ready pods, stuck rollouts, unavailable DaemonSets and StatefulSets, failed Jobs, Services with no or no ready endpoints, Ingresses pointing to missing Services, lost and pending volume claims, unhealthy nodes, autoscalers that cannot scale, failing GitOps objects and certificates expiring within 14 days. Each issue has a next step, and **Ask Assistant** starts an AI investigation of it.
- **Change history.** While connected, changes to Deployments, StatefulSets, DaemonSets, CronJobs, Services, Ingresses, ConfigMaps, Secrets, autoscalers, disruption budgets, network policies, RBAC objects and node cordons are recorded as field-level diffs with the field manager that made them. A *Change History* view and a per-object *Changes* tab show them. History is kept in memory only; Secret values are stored as hashes.
- **Compare.** Any two objects of the same kind side by side (for example the same Deployment in two namespaces), ignoring server-assigned fields, with configuration-only and differences-only views.
- **Certificates.** TLS certificates found in Secrets with expiry, subject names, issuer, the Ingresses that use them and their cert-manager Certificate. Certificates are parsed in the background process and only metadata reaches the window.
- **Command palette and keyboard shortcuts.** Ctrl/⌘+K jumps to views, resource kinds, namespaces, clusters and objects by name. `g` then a letter navigates (`g i` Issues, `g p` Pods, `g d` Deployments, `g c` Change History…), `/` focuses the current filter and `?` lists every shortcut.
- **Set image** for Deployments, StatefulSets, DaemonSets, ReplicaSets and CronJobs, with a required dry run.
- **Debug container.** Adds an ephemeral container (image configurable in Settings) to a running pod, sharing the target container's processes, and opens a shell in it.
- AI assistant and MCP tools `cluster_issues`, `recent_changes` and `list_certificates`.

### Changed
- **Security Scan is now Cluster Audit**, with 52 rules (28 new): reliability (single replica, missing or drain-blocking PodDisruptionBudgets, no spread, autoscalers on containers without requests, pending claims), efficiency (unused ConfigMaps, Secrets and claims, released volumes, finished Jobs without a TTL), more security checks (runtime socket mounts, UID 0, host ports, unmasked /proc, unsafe sysctls, AppArmor disabled, privilege escalation verbs, pod exec and nodes/proxy access, anonymous bindings, open LoadBalancers, Ingresses without TLS, credentials in ConfigMaps) and **removed API versions** still used by manifests or tools (from last-applied configuration and managed fields). Findings carry CIS Benchmark and NSA/CISA labels, and objects or namespaces can opt out with the `k8sconsole.io/ignore-checks` annotation. The security score still counts security findings only.

### Fixed
- Assistant replies to a conversation started from elsewhere in the app no longer lose their first streamed event.

### Security
- Electron 43.8.1, which distrusts the compromised eMudhra intermediate certificates.
- `ws` 8.23.1 (used for pod exec, port forwarding and ECS Exec), fixing memory exhaustion through unbounded automatic pong replies (GHSA-37g9-w4hg-h9qr).

## [1.4.0] - 2026-10-30

### Added
- **GitOps.** Flux (Kustomizations, HelmReleases, Git/OCI/Helm sources, image automation) and Argo CD (Applications, ApplicationSets) with sync, health, source, revision and errors. Actions, each confirmed: reconcile, suspend and resume (Flux); refresh, hard refresh and sync (Argo CD).
- **Cost monitoring.**
  - **Kubernetes:** estimated monthly cost by namespace and workload, from requests and live usage. It also shows idle (requested but unused) cost, unallocated cluster capacity, and rightsizing recommendations from peak usage.
  - **Amazon ECS:** Fargate cost per service, with a smaller valid task size suggested from 24-hour utilization.
  - **Rates:** editable in the Cost view.
- **Image vulnerability scanning** for images running in Kubernetes and in ECS task definitions. Reads Trivy Operator reports from the cluster (agent-free for the app) or scans with a local `trivy`, with ECR images authenticated through the app's AWS connection. Shows severity counts, fixable vulnerabilities and the workloads affected.
- **Built-in MCP server**, off by default. Claude Code, Claude Desktop, Cursor and other MCP clients can use K8sConsole's read-only tools against the connected cluster and AWS account. It listens on 127.0.0.1 only, needs a bearer token, rejects browser origins, and lists recent calls in Settings.
- **Extensions:** declarative JSON add-ons that add terminal commands (typed in, never run automatically), links and policy rules. No third-party code runs inside the app.
- **Hotbar:** pin clusters for one-click switching (Alt+1…9).
- AI assistant tools for GitOps, cost and image vulnerabilities.

## [1.3.0] - 2026-10-20

### Added
- **Built-in ECS Exec.** Container shells connect directly through ECS `ExecuteCommand` and the Session Manager protocol, so the aws CLI and Session Manager plugin are no longer needed. This also works with IAM roles assumed in the app. Tested live against Fargate.

### Changed
- macOS builds use the hardened runtime, and the Release workflow signs with a Developer ID and notarizes as soon as the signing secrets are configured (see `docs/MACOS-SIGNING.md`).
- Clearer first-launch instructions for macOS 15, where right-click → Open no longer bypasses Gatekeeper.

## [1.2.1] - 2026-10-20

### Fixed
- Object names `.` and `..` are rejected when building Kubernetes API paths. Before, they could address the parent API path instead of an object. Found by fuzz testing.
- The YAML validator (editor, apply, assistant proposals) reports documents with an alias to a missing anchor as invalid YAML instead of throwing. Found by fuzz testing.

### Security
- Releases include signed build provenance (SLSA, verifiable with `gh attestation verify`) and a CycloneDX SBOM of everything that ships.
- Property-based fuzz tests (fast-check) for API path building, the `app://` protocol, the AWS read-only guard, settings and connection input, terminal suggestions and manifest validation.
- CodeQL code scanning, dependency review on pull requests, a production `npm audit` gate, OpenSSF Scorecard, secret-scanning push protection, and workflow hardening (SHA-pinned actions, least-privilege tokens, no persisted credentials).

## [1.2.0] - 2026-10-20

### Added
- **macOS** builds for Apple Silicon and Intel (`.dmg` and `.zip`) and **Windows** x64 builds (installer and portable `.zip`), alongside the Linux `.deb`.
- Windows terminal support: PowerShell 7, Windows PowerShell or `cmd.exe`, plus Git Bash when chosen. Tools such as `kubectl`, `helm`, `aws` and the Session Manager plugin are found through `PATHEXT`.
- macOS application and window menus.

### Changed
- The terminal's native module now ships next to the app archive (`resources/node-pty`) on every platform.

## [1.1.0] - 2026-10-19

### Added
- **Amazon ECS workspace.**
  - **Connecting:** AWS profiles (access keys, SSO, role profiles, credential process) or the default credential chain (environment, EC2 instance profile, ECS task role), with optional IAM role assumption. Connections are read-only by default.
  - **Screens:** clusters, services, tasks with stop reasons, task definitions with JSON editing, CloudWatch logs and metrics, a service map, events, a security scan, an AWS shell terminal tab and ECS Exec.
  - **Actions:** scale, redeploy, roll back, run or stop tasks, register and deregister revisions, and create or delete services, each with a confirmation.
- AI assistant tools for ECS (read-only).
- Error boundaries: a failing view shows the error with **Try again** instead of a blank window.

### Fixed
- A quick pan on the Cluster Map or Service Map could blank the window.
- Task definition revision picker could jump to the newest revision while loading.

## [1.0.0] - 2026-10-18

### Added
- First public release:
  - Kubernetes resources, YAML editing with dry run, Cluster Map, Relationship Graph, Event Timeline, Monitor
  - logs, pod shells, an integrated terminal, port forwarding
  - Security Scan with fixes, Access (who-can, permission matrix, role editor), Helm, and the AI Assistant

[Unreleased]: https://github.com/AAnkitpatel/k8sconsole/compare/v1.5.0...HEAD
[1.7.0]: https://github.com/AAnkitpatel/k8sconsole/releases/tag/v1.7.0
[1.6.0]: https://github.com/AAnkitpatel/k8sconsole/releases/tag/v1.6.0
[1.5.0]: https://github.com/AAnkitpatel/k8sconsole/releases/tag/v1.5.0
[1.4.0]: https://github.com/AAnkitpatel/k8sconsole/releases/tag/v1.4.0
[1.3.0]: https://github.com/AAnkitpatel/k8sconsole/releases/tag/v1.3.0
[1.2.1]: https://github.com/AAnkitpatel/k8sconsole/releases/tag/v1.2.1
[1.2.0]: https://github.com/AAnkitpatel/k8sconsole/releases/tag/v1.2.0
[1.1.0]: https://github.com/AAnkitpatel/k8sconsole/releases/tag/v1.1.0
[1.0.0]: https://github.com/AAnkitpatel/k8sconsole/releases/tag/v1.0.0
