# Secrets (Vault)

- **Envelope-Verschlüsselung:** Jede Version eines Secrets bekommt einen eigenen Datenschlüssel (AES-256-GCM). Dieser wird mit dem Master-Key verschlüsselt. AAD bindet den Chiffretext an Secret und Version.
- **Master-Keys** liegen nur in `LORZ_MASTER_KEYS` (Env oder Docker-Secret `LORZ_MASTER_KEYS_FILE`), **nie in der Datenbank**. Ein Datenbank-Backup allein reicht also nicht zum Entschlüsseln. Den Master-Key separat sichern!
- **Rotation der Werte:** Ein erneutes `PUT` erzeugt eine neue Version; ältere Versionen bleiben lesbar (`get(…, { version })`).
- **Rotation des Master-Keys:** Neuen Schlüssel vorn in `LORZ_MASTER_KEYS` eintragen (`neu:…,alt:…`), Server neu starten, dann `node cli.mjs secrets:rewrap` ausführen und anschließend den alten Schlüssel entfernen.
- **Bereiche:** global (Plattform) und pro Mandant (BYOK, Recht `secret.manage`). Beim Auflösen gewinnt das Mandanten-Secret, danach greift das globale Secret, danach `LORZ_SECRET_<NAME>` bzw. `LORZ_SECRET_<NAME>_FILE`.
- **Keine API gibt Werte zurück.** Werte werden nur serverseitig gelesen, z. B. in Functions über `ctx.secret("NAME")`, und nur, wenn die Function den Namen in `secrets` deklariert. Jede Änderung wird im Audit-Log festgehalten.

```
PUT    /api/v1/admin/secrets/<NAME>                 {value, description?}   (Plattform-Admin)
DELETE /api/v1/admin/secrets/<NAME>
PUT    /api/v1/tenants/<id>/secrets/<NAME>          (secret.manage)
GET    /api/v1/tenants/<id>/secrets                 (nur Metadaten)
```
