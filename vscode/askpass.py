#!/usr/bin/env python3
"""OpenSSH 的一次性输入请求。回答只经过当前会话的本机 Unix 套接字。"""
import json
import os
import socket
import sys

with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
    client.connect(os.environ["RCT_ASKPASS_SOCKET"])
    prompt = {"prompt": sys.argv[1] if len(sys.argv) > 1 else "SSH",
              "root": os.getenv("RCT_ASKPASS_ROOT", ""),
              "type": os.getenv("SSH_ASKPASS_PROMPT", "")}
    client.sendall((json.dumps(prompt) + "\n").encode())
    answer = client.makefile("r", encoding="utf-8").readline()
    if not answer:
        sys.exit(1)
    sys.stdout.write(answer)
