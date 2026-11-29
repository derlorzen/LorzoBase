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

## Verschieben, Kopieren, signierte Uploads

| Aktion                     | Native API                                                               | Supabase (`supabase-js`)  |
| -------------------------- | ------------------------------------------------------------------------ | ------------------------- |
| Verschieben/Umbenennen     | `POST /api/v1/storage/:bucket/move` `{from, to, toBucket?}`              | `move()`                  |
| Kopieren                   | `POST /api/v1/storage/:bucket/copy` `{from, to, toBucket?}`              | `copy()`                  |
| Upload-Link erzeugen       | `POST /api/v1/storage/:bucket/upload-sign` `{path, expiresIn?, upsert?}` | `createSignedUploadUrl()` |
| Über Upload-Link hochladen | `PUT /api/v1/storage/:bucket/signed-upload/<path>?token=…`               | `uploadToSignedUrl()`     |

- **Verschieben** ändert nur den Datensatz, solange Treiber, Verschlüsselung und Mandantenbezug von Quelle und Ziel gleich sind – die Datei selbst bleibt liegen. Sonst wird kopiert und die Quelle gelöscht. Zielregeln (Größe, Dateitypen) gelten.
- **Kopieren** liest mit den Rechten des Aufrufers und speichert neu: Schreibrecht, Quota, Dateityp-Prüfung, Virenscan und Verschlüsselung gelten am Ziel.
- **Upload-Links** erlauben z. B. Uploads direkt aus dem Browser, ohne Sitzung. Das Schreibrecht wird beim Erzeugen geprüft; der Link gilt nur für genau diesen Pfad, standardmäßig 2 Stunden, und ohne `upsert` nur einmal. Upload- und Download-Token sind kryptografisch getrennt.

## Fortsetzbare Uploads (tus)

Große Dateien und wackelige Verbindungen: Uploads nach dem [tus-Protokoll](https://tus.io) 1.0 (Server: offizielles `@tus/server`) setzen nach einem Abbruch an der letzten Stelle fort. Client z. B. [`tus-js-client`](https://github.com/tus/tus-js-client) oder Uppy.

| Endpunkt                                  | Metadaten                                                  | Besonderheiten                            |
| ----------------------------------------- | ---------------------------------------------------------- | ----------------------------------------- |
| `/api/v1/storage/uploads`                 | `bucket`, `path`, `contentType`, optional `upsert: "true"` | Mandant über `X-Lorz-Tenant`              |
| `/storage/v1/upload/resumable` (Supabase) | `bucketName`, `objectName`, `contentType`                  | Überschreiben mit Header `x-upsert: true` |

```ts
import { Upload } from "tus-js-client";
new Upload(file, {
  endpoint: "https://api.example.com/storage/v1/upload/resumable",
  chunkSize: 6 * 1024 * 1024,
  headers: { authorization: `Bearer ${accessToken}`, "x-upsert": "true" },
  metadata: { bucketName: "videos", objectName: "2026/intro.mp4", contentType: "video/mp4" },
}).start();
```

Ablauf und Schutz:

- Beim Anlegen prüft LorzoBase Bucket, Pfad, Mandant, Schreibrecht und die **angekündigte Größe** (`Upload-Length` ist Pflicht) gegen Bucket- und Serverlimit – bevor ein Byte angenommen wird.
- Teile landen in `STORAGE_TMP_DIR/tus`. Ist die Datei vollständig, läuft sie durch den **normalen Upload-Pfad** (Typprüfung, Quota, Malware-Scan, Verschlüsselung, Zieltreiber); danach wird die Zwischenablage gelöscht – auch bei Ablehnung.
- Fortsetzen, Status (`HEAD`) und Abbrechen (`DELETE`) darf nur, wer den Upload begonnen hat; fremde und unbekannte IDs sehen gleich aus (404).
- Abgebrochene Uploads werden nach 24 Stunden entfernt.
- CORS folgt `CORS_ORIGINS` (kein `*`).
- Ein laufender Upload ist an eine Instanz gebunden (In-Memory-Sperre); bei mehreren Instanzen Sticky Sessions verwenden.

## Bildtransformationen

Bilder (JPEG, PNG, WebP, AVIF, GIF) lassen sich beim Abruf verkleinern und umwandeln – mit [sharp](https://sharp.pixelplumbing.com/) (libvips). Die Parameter heißen wie bei Supabase:

| Parameter         | Werte                                                                                                              |
| ----------------- | ------------------------------------------------------------------------------------------------------------------ |
| `width`, `height` | 1–2500 Pixel; nie größer als das Original                                                                          |
| `resize`          | `cover` (Standard, füllt und schneidet zu), `contain` (passt hinein), `fill` (verzerrt)                            |
| `quality`         | 20–100, Standard 80                                                                                                |
| `format`          | `origin`, `webp`, `avif`, `jpeg`, `png`; ohne Angabe WebP, wenn der Client es akzeptiert, sonst das Originalformat |

- Nativ: `GET /api/v1/storage/<bucket>/object/<pfad>?width=300&format=webp`, öffentliche URLs genauso; signierte Links übernehmen die Transformation aus `POST …/sign` mit `transform: { … }` (im Token signiert, Query-Parameter werden ignoriert).
- SDK: `storage.download(b, p, { transform })`, `storage.publicUrl(b, p, null, transform)`, `storage.createSignedUrl(b, p, 3600, false, transform)`.
- supabase-js: `download(path, { transform })`, `getPublicUrl(path, { transform })`, `createSignedUrl(path, s, { transform })` über `/storage/v1/render/image/{authenticated,public,sign}/…` – mit dem offiziellen Client getestet.

Schutz: keine SVG-Verarbeitung, Quelle höchstens `STORAGE_TRANSFORM_MAX_SOURCE_BYTES` (25 MB) und `STORAGE_TRANSFORM_MAX_PIXELS` (40 MP, gegen Dekompressionsbomben), höchstens `STORAGE_TRANSFORM_CONCURRENCY` (2) gleichzeitige Umwandlungen mit je einem libvips-Thread. EXIF/GPS-Metadaten werden entfernt, die Ausrichtung wird angewendet. Ergebnisse landen in einem LRU-Zwischenspeicher im Arbeitsspeicher (`STORAGE_TRANSFORM_CACHE_MB`, 64 MB) und haben ein eigenes ETag (bedingte Anfragen → 304). Abschalten: `STORAGE_IMAGE_TRANSFORM=false`.

Das Docker-Image enthält sharp. Bei eigenem Build ohne sharp antworten Transformationen mit `503`, Originale bleiben abrufbar.

## Administration

Admin → Storage: Bucket anklicken öffnet die **Dateiansicht** mit Ordnern (aus den Pfaden), Mandant, Eigentümer, Größe, Typ; Download und Löschen (im Audit-Log als Plattform-Admin). **Einstellungen** eines Buckets lassen sich nachträglich ändern: maximale Dateigröße, erlaubte Typen, Aufbewahrung, öffentlich (nicht bei verschlüsselten Buckets). Treiber, Mandantenbezug und Verschlüsselung sind fest. Änderungen gelten für neue Uploads.
