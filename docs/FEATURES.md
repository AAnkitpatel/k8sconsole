# K8sConsole feature list

Everything K8sConsole does, grouped by area, as of version 1.7.0. The version in brackets is the release that added a feature; see [CHANGELOG.md](../CHANGELOG.md) for details.

K8sConsole is a desktop app. It connects with your own kubeconfig and AWS credentials and installs nothing in your clusters.

## Connecting

- Every context from `~/.kube/config`, `$KUBECONFIG`, added files and folders, or pasted YAML. Files are watched for changes.
- Client certificates, tokens, exec plugins (EKS, GKE, AKS, kubelogin), OIDC and proxies. Connections recover automatically.
- Hotbar: pin clusters and switch with one click or Alt+1…9. [1.4]
- Amazon ECS with AWS profiles (access keys, IAM Identity Center/SSO, `role_arn`, credential process) or the default credential chain, optionally assuming an IAM role. Read-only by default.

## Find and fix problems

- **Issues:** one ranked queue of what is broken now, grouped under the owning workload, with a next step for each. *Ask Assistant* starts an AI investigation. [1.5]
- **Change History:** field-level diffs of changes to workloads, Services, Ingresses, ConfigMaps, Secrets (values hashed), autoscalers, policies, RBAC and node cordons, with the tool that made each change. [1.5]
- **Event Timeline:** events per object over time, with warnings highlighted.
- **Compare:** two objects of the same kind side by side, ignoring server-assigned fields. [1.5]
- **Debug container:** add an ephemeral container to a running pod and get a shell in it. [1.5]
- **Set image** with a required dry run. [1.5]

## See the cluster

- Live tables for 38 built-in kinds and every custom resource, with YAML editing, server-side dry run and conflict-safe apply.
- **Cluster Map** (namespace graph and node map) and a **relationship graph** for every object.
- **Monitor:** live CPU, memory, network and disk from the kubelet or metrics-server. With Prometheus, up to 7 days of history. [Prometheus: 1.6]
- **Traffic:** live request rates, 5xx error rates, p95 latency and dropped flows between workloads, from Istio or Cilium Hubble metrics in Prometheus. [1.7]
- **Add-ons:** cert-manager, Argo Rollouts, Gateway API and KEDA status, with broken references called out (missing Services, Gateways, issuers, scale targets, Secrets). [1.7]
- **Certificates:** every TLS certificate in Secrets with expiry, names, issuer, the Ingresses that use it and its cert-manager status. [1.5]
- **GitOps:** Flux and Argo CD objects with sync, health, source and errors; reconcile, suspend, resume, refresh and sync. [1.4]

## Plan and secure

- **Cluster Audit:** more than 50 checks across security, reliability and efficiency, with CIS Benchmark and NSA/CISA labels, a security score and one-click fixes that dry-run first. [1.5]
- **Upgrade Impact:** what breaks on a newer Kubernetes version. It checks removed APIs in manifests and Helm releases, deprecated API calls seen by the API server, kubelet skew and CRD stored versions. [1.6]
- **Network Path:** whether NetworkPolicies allow traffic from a pod to a pod or Service, naming the policy and rule. [1.6]
- **Access:** "who can…?", a permission matrix for any subject, and a visual Role and binding editor.
- **Image vulnerabilities:** from Trivy Operator or a local Trivy, grouped by image, by CVE or by fix. [1.4, pivots 1.6]
- **Cost:** estimated cost by namespace and workload, idle cost and rightsizing; OpenCost allocation when installed; Fargate cost per ECS service. [1.4, OpenCost 1.6]

## Work in the cluster

- Streaming logs (follow, previous, timestamps, search, download) and interactive pod shells.
- **Integrated terminal:** zsh or bash with cluster shells bound to the selected cluster and namespace, kubectl completion and inline suggestions.
- **Helm:** releases, values, history, rollback, upgrade, uninstall, repositories, chart search and install with dry run.
- Port forwarding (127.0.0.1 only), scale, restart, evict, cordon, drain and CronJob runs, each confirmed.
- **Command palette** (Ctrl/⌘+K) and `g` shortcuts: `g i` Issues, `g m` Monitor, `g u` Upgrade Impact, `g n` Network Path, `g r` Traffic, `g e` Add-ons, `?` for all of them. [1.5]

## Amazon ECS

- Clusters, services, tasks, task definitions, CloudWatch logs and metrics, a service map, events and a security scan.
- Built-in ECS Exec shells (no aws CLI or Session Manager plugin needed). [1.3]
- With write access switched on: scale, redeploy, roll back, run and stop tasks, register revisions, create and delete services, each confirmed.

## AI and automation

- **AI Assistant:** investigates with read-only tools and drafts changes for you to review, dry-run and apply. It never changes anything on its own, and Secret values are never sent.
  - Uses your Claude API key, or your Claude Code login with no key at all. [Claude Code: 1.6]
  - Tools include issues, recent changes, certificates, upgrade impact, network path, Prometheus, OpenCost, add-ons and traffic. [1.5–1.7]
- **MCP server:** local only (127.0.0.1 and a token), with read-only tools for Claude Code, Claude Desktop, Cursor and other clients. An optional write endpoint dry-runs each change and waits for your approval in the app. [1.4, writes 1.6]
- **Extensions:** declarative JSON that adds terminal commands, links and policy rules; no third-party code runs. [1.4]

## Install

- Linux: .deb (Ubuntu 22.04+, Debian 12+), .rpm (Fedora 39+, RHEL 9+, openSUSE) and AppImage. [.rpm and AppImage: 1.7]
- macOS (Apple Silicon and Intel) .dmg and .zip.
- Windows 10/11 installer and portable .zip.
- Each release ships a Homebrew cask and winget manifests, checksums, a CycloneDX SBOM and signed build provenance. [manifests: 1.7]
