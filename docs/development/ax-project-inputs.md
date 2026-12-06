# AX project task inputs

Project profile collection and change notices have a task-specific input file:
`harvest-input.json` for `PROFILE_HARVEST`, and `change-notice-input.json` for
`PROFILE_CHANGE_NOTICE`. The platform writer gives the caller the exact
Guest path under the task's scratch directory. It leaves the project checkout
untouched and does not pass a GitLab credential to the install command.

The writer checks the active claim and the original successful preparation
before staging bytes. Its durable installation identity binds the task and
trigger to the preparation identity and the SHA-256 of the input. The Guest
validates the destination and the staged digest before writing the file.

After a restart, a new owner can recover the same installation only with
matching inputs. If the original request was dispatched and its acknowledgement
was lost, recovery observes that attempt and reads its result instead of
uploading or starting another installation. An undispatched request that is
already durably prepared can still be sent once through the execution
checkpoint. Changed inputs are rejected.

The Runner includes a preparation command for the trusted writable side of a
project reference mount. It checks out the task's pinned commit under
`checkout/` and returns the project, task, commit, and lockfile digest after
publishing the directory. The preparer receives the checkout request over
standard input. The reader checks the read-only mount, commit, lockfile digest,
and the receipt's project and task before preparing task inputs.

Production use still requires a trusted provisioner to run the preparation
command, retain the receipt, and admit the reader on the matching AX runtime.
