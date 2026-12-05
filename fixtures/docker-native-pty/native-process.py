#!/usr/bin/python3
import os
import sys


def report(label):
    size = os.get_terminal_size(0)
    print(label, os.getpid(), size.columns, size.lines, os.environ.get("TERM"), flush=True)


report("READY")
for line in sys.stdin:
    report(line.strip())
