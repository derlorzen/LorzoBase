"""Minimal SFTP test server (asyncssh). Usage: sftp_server.py <port> <root> <user> <password>"""
import asyncio
import sys

import asyncssh

port, root, user, password = int(sys.argv[1]), sys.argv[2], sys.argv[3], sys.argv[4]


class Server(asyncssh.SSHServer):
    def begin_auth(self, username):
        return True

    def password_auth_supported(self):
        return True

    def validate_password(self, username, pw):
        return username == user and pw == password


async def main():
    key = asyncssh.generate_private_key("ssh-ed25519")
    await asyncssh.listen(
        "127.0.0.1",
        port,
        server_host_keys=[key],
        server_factory=Server,
        sftp_factory=lambda chan: asyncssh.SFTPServer(chan, chroot=root.encode()),
    )
    print("ready", flush=True)
    await asyncio.Future()


asyncio.run(main())
