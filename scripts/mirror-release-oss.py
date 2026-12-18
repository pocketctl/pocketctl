"""Mirror a verified release bundle to Beijing OSS or prune its historical release objects."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import tempfile

import oss2


RETAIN_RELEASES = 20
LATEST_RELEASE_KEY = "releases/latest.json"
STABLE_RELEASE_TAG = re.compile(r"v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)")
RELEASE_TAG = re.compile(r"v([0-9]+)\.([0-9]+)\.([0-9]+)(?:-rc([0-9]+))?")


def readback_matches(bucket, key, source, scratch):
    try:
        bucket.get_object_to_file(key, str(scratch))
    except oss2.exceptions.NoSuchKey:
        return False
    if scratch.stat().st_size != source.stat().st_size or digest(scratch) != digest(source):
        raise ValueError(f"Published object differs from the verified release: {key}")
    return True


def digest(path):
    checksum = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            checksum.update(chunk)
    return checksum.digest()


def version_order(tag):
    major, minor, patch, rc = RELEASE_TAG.fullmatch(tag).groups()
    return int(major), int(minor), int(patch), rc is None, int(rc or 0)


def release_files(bundle):
    manifest = bundle / "release-candidate-manifest.json"
    files = []
    for asset in json.loads(manifest.read_text())["assets"]:
        files.extend([asset["name"], asset["name"] + ".sha256"])
    return [*files, manifest.name]


def release_inventory(bucket):
    inventory = {}
    for obj in oss2.ObjectIterator(bucket, prefix="releases/"):
        tag, _, name = obj.key[len("releases/"):].partition("/")
        if RELEASE_TAG.fullmatch(tag) and name:
            inventory.setdefault(tag, set()).add(name)
    return inventory


def prune_history(bucket, current, files):
    inventory = release_inventory(bucket)
    assets = set(files)
    complete = sorted((tag for tag, names in inventory.items() if assets <= names),
                      key=version_order, reverse=True)
    if current not in complete:
        raise ValueError(f"Verified release missing from OSS inventory: {current}")
    if len(complete) < RETAIN_RELEASES:
        print(f"Only {len(complete)} complete releases; deleted 0 objects")
        return

    cutoff = min(version_order(complete[RETAIN_RELEASES - 1]), version_order(current))
    # Preserve the newest stable release even if it predates macOS archives.
    legacy = {name for name in assets if ".dmg" not in name and ".zip" not in name}
    latest_stable = max((tag for tag, names in inventory.items()
                         if "-rc" not in tag and legacy <= names and
                         (assets <= names or not (assets - legacy) & names)),
                        key=version_order, default=None)
    candidates = {}
    for tag, names in inventory.items():
        if version_order(tag) < cutoff and tag != latest_stable:
            keys = sorted(f"releases/{tag}/{name}" for name in names & assets)
            if keys:
                candidates[tag] = keys

    count = sum(map(len, candidates.values()))
    print(f"Retention cutoff {complete[RETAIN_RELEASES - 1]}, current {current}, "
          f"latest complete stable {latest_stable}; planned deletions: {count}", flush=True)
    for tag in sorted(candidates, key=version_order):
        keys = candidates[tag]
        print(f"Deleting {keys}", flush=True)
        result = bucket.batch_delete_objects(keys)
        if set(result.deleted_keys) != set(keys):
            raise RuntimeError(f"Incomplete OSS deletion response for {tag}")

    if candidates:
        remaining = release_inventory(bucket)
        for tag in candidates:
            if remaining.get(tag, set()) & assets:
                raise RuntimeError(f"Release objects still visible after deletion: {tag}")
    print(f"Verified deletion of {count} objects across {len(candidates)} historical releases")


def publish_latest(bucket, version):
    if not STABLE_RELEASE_TAG.fullmatch(version):
        raise ValueError(f"Cannot publish a non-stable version as latest: {version}")

    try:
        current_payload = bucket.get_object(LATEST_RELEASE_KEY).read()
    except oss2.exceptions.NoSuchKey:
        pass
    else:
        current_index = json.loads(current_payload)
        current = current_index.get("tag_name") if isinstance(current_index, dict) else None
        if not isinstance(current, str) or not STABLE_RELEASE_TAG.fullmatch(current):
            raise ValueError("Invalid current latest release index")
        if version_order(current) >= version_order(version):
            return

    payload = (json.dumps({"tag_name": version}, separators=(",", ":")) + "\n").encode()
    bucket.put_object(LATEST_RELEASE_KEY, payload, headers={
        "Content-Type": "application/json",
        "Cache-Control": "public, max-age=60",
    })
    if bucket.get_object(LATEST_RELEASE_KEY).read() != payload:
        raise ValueError("Latest release index differs after upload")
    print(f"Verified {LATEST_RELEASE_KEY} for {version}", flush=True)


def mirror(bucket, version, bundle, *, update_latest=False):
    with tempfile.TemporaryDirectory() as directory:
        scratch = Path(directory) / "readback"
        for name in release_files(bundle):
            source = bundle / name
            key = f"releases/{version}/{name}"
            if not readback_matches(bucket, key, source, scratch):
                try:
                    bucket.put_object_from_file(key, str(source), headers={
                        "x-oss-forbid-overwrite": "true",
                        "Cache-Control": "public, max-age=31536000, immutable",
                    })
                except oss2.exceptions.ServerError as exc:
                    if exc.code != "FileAlreadyExists":
                        raise
                if not readback_matches(bucket, key, source, scratch):
                    raise ValueError(f"Missing after upload: {key}")
            print(f"Verified {key} ({source.stat().st_size} bytes)", flush=True)
    if update_latest:
        publish_latest(bucket, version)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("version")
    parser.add_argument("bundle", type=Path)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--prune-history", action="store_true")
    mode.add_argument("--publish-latest", action="store_true")
    args = parser.parse_args()
    auth = oss2.StsAuth(os.environ["OSS_ACCESS_KEY_ID"], os.environ["OSS_ACCESS_KEY_SECRET"],
                        os.environ["OSS_SESSION_TOKEN"], auth_version=oss2.AUTH_VERSION_4)
    bucket = oss2.Bucket(auth, "https://oss-cn-beijing.aliyuncs.com", "pocketctl-daemon",
                         region="cn-beijing")
    if args.prune_history:
        prune_history(bucket, args.version, release_files(args.bundle))
    else:
        mirror(bucket, args.version, args.bundle, update_latest=args.publish_latest)
