// Parses TLS certificates from Secrets in the main process. Only metadata (subject, SANs, dates) leaves this module.
import { X509Certificate } from 'node:crypto';
import type { KubeObject } from '../shared/types';
import { commonName, daysUntil, fromCertManager, pemBlocks, type CertInfo, type CertManagerCert } from '../shared/certs';

const MAX_PEM = 512 * 1024;

function decode(v: unknown): string | null {
  if (typeof v !== 'string' || v.length > MAX_PEM * 2) return null;
  try {
    return Buffer.from(v, 'base64').toString('utf8');
  } catch {
    return null;
  }
}

/** Certificates found in one Secret's data, leaf first per key. Private keys are never read. */
export function certsFromSecret(s: KubeObject, now = Date.now()): Omit<CertInfo, 'usedBy' | 'managedBy'>[] {
  const out: Omit<CertInfo, 'usedBy' | 'managedBy'>[] = [];
  const data: Record<string, string> = (s as any).data ?? {};
  for (const [key, raw] of Object.entries(data)) {
    if (/\.key$|^tls\.key$|private/i.test(key)) continue;
    const text = decode(raw);
    if (!text || !text.includes('-----BEGIN CERTIFICATE-----')) continue;
    pemBlocks(text).slice(0, 20).forEach((pem, index) => {
      try {
        const c = new X509Certificate(pem);
        const notAfter = new Date(c.validTo).toISOString();
        out.push({
          namespace: s.metadata.namespace ?? '',
          secret: s.metadata.name,
          key,
          index,
          subject: commonName(c.subject),
          issuer: commonName(c.issuer),
          sans: (c.subjectAltName ?? '').split(/,\s*/).map((x) => x.replace(/^(DNS|IP Address|URI|email):/, '')).filter(Boolean),
          notBefore: new Date(c.validFrom).toISOString(),
          notAfter,
          daysLeft: daysUntil(notAfter, now),
          isCA: c.ca,
          selfSigned: c.subject === c.issuer && c.checkIssued(c),
          fingerprint: c.fingerprint256.replace(/:/g, '').slice(0, 16).toLowerCase(),
        });
      } catch {
        // Not a parseable certificate: skip.
      }
    });
  }
  return out;
}

/** Joins certificates with the Ingresses that use them and the cert-manager Certificates that issue them. */
export function certificateInventory(secrets: KubeObject[], ingresses: KubeObject[], certManager: KubeObject[], now = Date.now()): { certificates: CertInfo[]; certManager: CertManagerCert[] } {
  const usedBy = new Map<string, string[]>();
  for (const ing of ingresses) for (const t of ing.spec?.tls ?? []) if (t.secretName) {
    const k = `${ing.metadata.namespace}/${t.secretName}`;
    usedBy.set(k, [...(usedBy.get(k) ?? []), `${ing.metadata.namespace}/${ing.metadata.name}`]);
  }
  const cm = certManager.map(fromCertManager);
  const managedBy = new Map(cm.map((c) => [`${c.namespace}/${c.secretName}`, c.name]));
  const certificates: CertInfo[] = [];
  for (const s of secrets) {
    const type = (s as any).type;
    if (type === 'kubernetes.io/service-account-token' || type === 'helm.sh/release.v1') continue;
    for (const c of certsFromSecret(s, now)) {
      const k = `${c.namespace}/${c.secret}`;
      certificates.push({ ...c, usedBy: usedBy.get(k) ?? [], managedBy: managedBy.get(k) ?? s.metadata.annotations?.['cert-manager.io/certificate-name'] });
    }
  }
  certificates.sort((a, b) => a.daysLeft - b.daysLeft || a.namespace.localeCompare(b.namespace) || a.secret.localeCompare(b.secret));
  return { certificates, certManager: cm };
}
