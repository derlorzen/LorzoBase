-- New permissions for storage, secrets, functions and realtime (LorzoBase 0.2).
update lorz.roles set permissions = permissions || array['storage.read','storage.write','secret.manage','function.invoke','realtime.subscribe']
  where tenant_id is null and key = 'admin';
update lorz.roles set permissions = permissions || array['storage.read','storage.write','function.invoke','realtime.subscribe']
  where tenant_id is null and key = 'member';
update lorz.roles set permissions = permissions || array['storage.read','realtime.subscribe']
  where tenant_id is null and key = 'guest';
