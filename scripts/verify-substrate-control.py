"""Check the runner's partial Control API against the release descriptors."""

import sys
from pathlib import Path

from google.protobuf.descriptor_pb2 import FileDescriptorSet
from google.protobuf.descriptor_pool import DescriptorPool


def control(path):
    pool = DescriptorPool()
    for file in FileDescriptorSet.FromString(Path(path).read_bytes()).file:
        pool.Add(file)
    return pool.FindServiceByName("substrate.ateapi.v1.Control")


checked = set()


def check_message(local, release):
    expected = local.full_name
    if expected == "substrate.ateapi.v1.MetadataTimestamp":
        expected = "google.protobuf.Timestamp"
    assert release.full_name == expected, (local.full_name, release.full_name)
    if expected in checked:
        return
    checked.add(expected)
    assert local.GetOptions().map_entry == release.GetOptions().map_entry, expected
    for field in local.fields:
        other = release.fields_by_number.get(field.number)
        # The DATA snapshot extension records provenance on an unused upstream tag.
        if field.full_name == "substrate.ateapi.v1.TagStatus.source_actor_uid":
            assert (field.number, field.type, field.label) == (4, field.TYPE_STRING, field.LABEL_OPTIONAL)
            assert other is None and field.name not in release.fields_by_name, field.full_name
            continue
        assert other and other.name == field.name, f"{field.full_name} tag {field.number}"
        assert field.label == other.label and field.has_presence == other.has_presence, field.full_name
        # The runner reads protobuf enums as their numeric values.
        if field.type == field.TYPE_INT32 and other.type == field.TYPE_ENUM:
            continue
        assert field.type == other.type, field.full_name
        if field.message_type:
            check_message(field.message_type, other.message_type)


runner, upstream = map(control, sys.argv[1:])
assert runner.methods
for method in runner.methods:
    other = upstream.methods_by_name[method.name]
    assert method.client_streaming == other.client_streaming, method.full_name
    assert method.server_streaming == other.server_streaming, method.full_name
    check_message(method.input_type, other.input_type)
    check_message(method.output_type, other.output_type)
print(f"Verified {len(runner.methods)} Control RPCs and {len(checked)} projected message types.")
