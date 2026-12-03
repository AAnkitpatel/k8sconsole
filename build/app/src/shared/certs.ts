// TLS certificate inventory: metadata only. Certificate bytes are parsed in the main process and never sent to the window.

export interface CertInfo {
  namespace: string;
  secret: string;
  /** Data key that holds the PEM, e.g. tls.crt or ca.crt. */
  key: string;
  /** Position in the PEM bundle (0 = leaf). */
  index: number;
  subject: string;
  issuer: string;
  sans: string[];
  notBefore: string;
  notAfter: string;
  daysLeft: number;
  isCA: boolean;
  selfSigned: boolean;
  fingerprint: string;
  /** Ingresses (namespace/name) that reference the Secret for TLS. */
  usedBy: string[];
  /** cert-manager Certificate that writes this Secret, if any. */
  managedBy?: string;
}

export interface CertManagerCert {
  namespace: string;
  name: string;
  secretName: string;
  dnsNames: string[];
  issuer: string;
  ready: boolean;
  message?: string;
  notAfter?: string;
  renewalTime?: string;
}

export type CertStatus = 'expired' | 'critical' | 'warning' | 'ok';

export function certStatus(daysLeft: number): CertStatus {
  if (daysLeft < 0) return 'expired';
  if (daysLeft <= 7) return 'critical';
  if (daysLeft <= 30) return 'warning';
  return 'ok';
}

export function daysUntil(iso: string, now = Date.now()): number {
  return Math.floor((Date.parse(iso) - now) / 86_400_000);
}

/** Extracts the CN (or the whole DN when there is none) from an X.509 distinguished name. */
export function commonName(dn: string): string {
  const parts = dn.split(/\n|,\s*(?=[A-Za-z.]+=)/).map((p) => p.trim());
  const cn = parts.find((p) => p.startsWith('CN='));
  return cn ? cn.slice(3) : parts.filter(Boolean).join(', ');
}

/** Splits a PEM text into its CERTIFICATE blocks. */
export function pemBlocks(text: string): string[] {
  return text.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
}

export function fromCertManager(o: { metadata: { namespace?: string; name: string }; spec?: any; status?: any }): CertManagerCert {
  const ready = (o.status?.conditions ?? []).find((c: any) => c.type === 'Ready');
  return {
    namespace: o.metadata.namespace ?? '',
    name: o.metadata.name,
    secretName: o.spec?.secretName ?? '',
    dnsNames: o.spec?.dnsNames ?? (o.spec?.commonName ? [o.spec.commonName] : []),
    issuer: `${o.spec?.issuerRef?.kind ?? 'Issuer'}/${o.spec?.issuerRef?.name ?? ''}`,
    ready: ready?.status === 'True',
    message: ready?.status === 'True' ? undefined : ready?.message,
    notAfter: o.status?.notAfter,
    renewalTime: o.status?.renewalTime,
  };
}
