# Storage

Providerunabhängiger Dateispeicher. Die Metadaten liegen in PostgreSQL (RLS-geschützt), die Dateien in einem Treiber.

## Treiber

| Treiber | Aktivierung                                                              | Hinweise                                                                                                                 |
| ------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| `local` | immer (`STORAGE_LOCAL_ROOT`)                                             | atomares Schreiben (temp + rename), Dateirechte 0600                                                                     |
| `s3`    | `STORAGE_S3_ENDPOINT`, `_BUCKET`, `_ACCESS_KEY_ID`, `_SECRET_ACCESS_KEY` | AWS S3, Cloudflare R2, Backblaze B2, MinIO, Wasabi; SigV4, Streaming-Upload, Range, Presigned URLs                       |
| `ftp`   | `STORAGE_FTP_URL=ftp(s)://user:pass@host:21/pfad`                        | FTPS mit explizitem TLS (`?insecure=1` nur für Tests); Upload als `.part` + Rename                                       |
| `sftp`  | `STORAGE_SFTP_URL=sftp://user[:pass]@host:22/pfad`                       | Schlüssel per `STORAGE_SFTP_PRIVATE_KEY_PATH`, Host-Fingerprint per `STORAGE_SFTP_HOST_FINGERPRINT` (dringend empfohlen) |

Jeder Bucket wählt seinen Treiber. Mehrere Treiber können gleichzeitig aktiv sein, z. B. Rechnungen auf S3 und Avatare lokal.

## Buckets

Anlegen im Admin-Dashboard (Storage) oder per `POST /api/v1/admin/storage/buckets`:

| Option                            | Bedeutung                                                                                                                  |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `tenantScoped` (Standard `true`)  | Dateien gehören einem Mandanten (`X-Lorz-Tenant`), Rechte `storage.read`/`storage.write`                                   |
| `tenantScoped: false`             | persönliche Dateien: Zugriff nur durch den hochladenden Benutzer (Supabase-Storage-Verhalten)                              |
| `public`                          | Download ohne Anmeldung über `/api/v1/storage/public/<bucket>/<tenant oder _>/<pfad>`                                      |
| `encrypted`                       | AES-256-GCM pro Objekt, Datenschlüssel mit dem Master-Key verpackt (nicht mit `public` kombinierbar; keine Range-Requests) |
| `maxFileSize`, `allowedMimeTypes` | z. B. `["image/*", "application/pdf"]`; leer = alles außer gefährlichen Typen                                              |
| `retentionDays`                   | automatische Löschung nach N Tagen                                                                                         |

## API

```
PUT    /api/v1/storage/<bucket>/object/<pfad>[?upsert=true]   Upload (Raw-Body oder multipart/form-data)
GET    /api/v1/storage/<bucket>/object/<pfad>[?download=1]    Download (Range, ETag, HEAD)
DELETE /api/v1/storage/<bucket>/object/<pfad>
GET    /api/v1/storage/<bucket>/list?prefix=&cursor=&limit=
POST   /api/v1/storage/<bucket>/sign  {path, expiresIn, download}  → zeitlich begrenzter Link
GET    /api/v1/tenants/<id>/storage/usage
```

Supabase-kompatibel: `POST|PUT /storage/v1/object/<bucket>/<pfad>`, `GET /storage/v1/object/authenticated|public/<bucket>/<pfad>`, `DELETE /storage/v1/object/<bucket>/<pfad>`.

## Sicherheit

- Physische Schlüssel sind UUIDs (`<bucket>/<tenant>/<uuid>`). Benutzerpfade sind nur Metadaten, deshalb ist Path Traversal auf Treiberebene ausgeschlossen. Pfade werden zusätzlich streng validiert.
- Der MIME-Typ wird aus den Magic Bytes bestimmt, nicht aus der Angabe des Clients. HTML, SVG, JavaScript und ausführbare Dateien sind blockiert, außer ein Bucket erlaubt sie ausdrücklich.
- Downloads werden mit `X-Content-Type-Options: nosniff` und `Content-Security-Policy: sandbox` ausgeliefert, riskante Typen immer als `attachment`.
- Quotas pro Mandant (`STORAGE_DEFAULT_TENANT_QUOTA_BYTES`, überschreibbar über `tenants.limits.storage_bytes`) werden serialisiert per Advisory-Lock geprüft.
- Optionaler Malware-Scan über ClamAV (`STORAGE_CLAMAV_HOST`), bevor die Datei gespeichert wird.
- Löschungen (auch durch das Löschen eines Mandanten) landen transaktional in einer GC-Queue; der Wartungsjob entfernt die Blobs mit Wiederholungsversuchen.
