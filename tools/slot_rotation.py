"""
Slot bookkeeping for the deploy helper's slot rotation (no GUI, no SSH).

The live proxy config is the only record of which box holds which slot: the ordered
`server` lines of the `ds_docs` upstream. Everything else is derived:
  slots = servers of ds_docs, in order
  idle  = configured app boxes that are not in a slot

Design and rules: .kiro/steering/n-slot-routing.md
  - ds_docs (hash $doc_id) and app_any (round robin) list the same slots in the same
    order. Plain `hash` maps by POSITION, so replacing one entry moves only that
    slot's documents.
  - Never change the number of slots here. That reshuffles every document.
"""
import re

_UPSTREAM = r"(upstream\s+{name}\s*\{{)(.*?)(\}})"
_SERVER = re.compile(r"^\s*server\s+([0-9.]+):80\s*;", re.M)


class SlotConfigError(Exception):
    pass


def _block(conf, name):
    m = re.search(_UPSTREAM.format(name=name), conf, re.S)
    if not m:
        raise SlotConfigError(f"upstream {name} not found in the proxy config")
    return m


def parse_upstream(conf, name):
    """Ordered list of backend IPs in the named upstream."""
    return _SERVER.findall(_block(conf, name).group(2))


def parse_slots(conf):
    """Return the slot list (ds_docs order). Raises if ds_docs and app_any disagree."""
    docs = parse_upstream(conf, "ds_docs")
    anys = parse_upstream(conf, "app_any")
    if not docs:
        raise SlotConfigError("ds_docs has no servers")
    if docs != anys:
        raise SlotConfigError(
            f"ds_docs {docs} and app_any {anys} differ. Fix the proxy config by hand "
            "before rotating: they must list the same slots in the same order.")
    if len(set(docs)) != len(docs):
        raise SlotConfigError(f"duplicate slot in {docs}")
    return docs


def idle_boxes(slots, all_boxes):
    """Boxes (any identifier, same type as slots) that are not in a slot, in the configured order."""
    return [b for b in all_boxes if b not in slots]


def _render_block(conf, name, servers):
    m = _block(conf, name)
    body = m.group(2)
    # Keep every non-server line (the `hash $doc_id;` directive, comments about the
    # block) and replace the server lines with the new ordered list.
    kept = [ln for ln in body.splitlines() if ln.strip() and not _SERVER.match(ln)]
    lines = [f"    server {ip}:80;   # slot {i + 1}" for i, ip in enumerate(servers)]
    new_body = "\n" + "\n".join(kept + lines) + "\n"
    return conf[: m.start(2)] + new_body + conf[m.end(2):]


def render(conf, slots):
    """Rewrite both upstreams with the same ordered slot list."""
    if not slots:
        raise SlotConfigError("refusing to write an empty slot list")
    out = _render_block(conf, "ds_docs", slots)
    return _render_block(out, "app_any", slots)


def replace_slot(slots, index, new_ip):
    """New slot list with slot `index` (0-based) pointing at `new_ip`. Length and order of
    the other slots are preserved."""
    if not 0 <= index < len(slots):
        raise SlotConfigError(f"no slot {index}")
    if new_ip in slots:
        raise SlotConfigError(f"{new_ip} already holds a slot")
    return slots[:index] + [new_ip] + slots[index + 1:]
