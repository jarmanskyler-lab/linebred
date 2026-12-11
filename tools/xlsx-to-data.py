#!/usr/bin/env python3
"""Build data.json for the app from the pedigree workbook.

The figures are read from the workbook's own Calc sheets, not recomputed
here. Two implementations of Wright's coefficient drift the moment either
changes, and the spreadsheet is the source of truth for the numbers.

A parent name that matches no animal row is dropped from the link but kept
in dRaw/sRaw, so the app does not invent a stub and the original text stays
visible. Cycles (an animal reachable from itself) are cut and reported.

Usage: python3 tools/xlsx-to-data.py <workbook.xlsx> [-o data.json]
"""
import argparse, datetime, json, sys
import openpyxl

TARGETS = ["MARK DONALD 77", "MCK DONALD DHU 43"]
SHORT = {"MARK DONALD 77": "77", "MCK DONALD DHU 43": "43"}
EOR_VALUES = ("Sire", "Dam", "Both")


def cell(row, hdr, name):
    i = hdr.get(name)
    if i is None or i >= len(row):
        return ""
    v = row[i]
    if v is None:
        return ""
    if isinstance(v, datetime.datetime):
        return v.date().isoformat()
    if isinstance(v, datetime.date):
        return v.isoformat()
    return str(v).strip()


def sheet(wb, name):
    ws = wb[name]
    it = ws.iter_rows(values_only=True)
    hdr = {str(h).strip(): i for i, h in enumerate(next(it)) if h is not None}
    return hdr, it


def num(s):
    try:
        return float(str(s).replace("%", "").replace(",", "").strip())
    except Exception:
        return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("workbook")
    ap.add_argument("-o", "--out", default="data.json")
    a = ap.parse_args()

    wb = openpyxl.load_workbook(a.workbook, read_only=True, data_only=True)

    # --- animals -----------------------------------------------------------
    hdr, it = sheet(wb, "Animals")
    animals, order = {}, []
    for row in it:
        n = cell(row, hdr, "Animal Name")
        if not n or n in animals:
            continue
        order.append(n)
        animals[n] = {
            "n": n,
            "sRaw": cell(row, hdr, "Sire"),
            "dRaw": cell(row, hdr, "Dam"),
            "r": cell(row, hdr, "Registration Number"),
            "b": cell(row, hdr, "Birth Date"),
            "x": cell(row, hdr, "Sex"),
            "st": cell(row, hdr, "Breeding Status"),
            "hs": cell(row, hdr, "Herd Status"),
            "sem": 1 if cell(row, hdr, "Frozen Semen Available").lower() in ("yes", "y", "true", "1") else 0,
            "liv": 1 if cell(row, hdr, "Currently in Living Herd").lower() in ("yes", "y", "true", "1") else 0,
            "note": cell(row, hdr, "Notes"),
            # End of Record: a myHERD lookup was done and AHA has no parent on
            # this side. Stored as given ("Sire", "Dam", "Both"); blank means
            # AHA has the parent or nobody has checked, and is dropped.
            "eor": cell(row, hdr, "End of Record").title(),
        }
    print(f"animals: {len(animals)}")

    eor_bad = [(n, r["eor"]) for n, r in animals.items() if r["eor"] and r["eor"] not in EOR_VALUES]
    if eor_bad:
        sys.exit(f"End of Record values other than Sire/Dam/Both: {eor_bad[:5]}")
    # A flag on a side that has a parent recorded contradicts itself. The app
    # would count the slot as filled anyway, but the workbook needs fixing.
    eor_clash = [n for n, r in animals.items()
                 if (r["eor"] in ("Sire", "Both") and r["sRaw"]) or (r["eor"] in ("Dam", "Both") and r["dRaw"])]
    if eor_clash:
        print(f"WARNING End of Record set on a side that has a parent: {eor_clash[:5]}")
    eor_n = {v: sum(1 for r in animals.values() if r["eor"] == v) for v in EOR_VALUES}
    print(f"End of Record: {sum(eor_n.values())} ({', '.join(f'{k} {v}' for k, v in eor_n.items())})")

    # --- precomputed figures ----------------------------------------------
    hdr, it = sheet(wb, "Calc_Inbreeding")
    coi = {}
    for row in it:
        n = cell(row, hdr, "Animal")
        if not n:
            continue
        coi[n] = (num(cell(row, hdr, "F (%)")), num(cell(row, hdr, "Max Depth (gens)")))

    hdr, it = sheet(wb, "Calc_Foundation")
    found = {}
    for row in it:
        n, f = cell(row, hdr, "Animal"), cell(row, hdr, "Foundation Sire")
        if not n or f not in SHORT:
            continue
        found.setdefault(n, {})[SHORT[f]] = (
            num(cell(row, hdr, "% Blood (expected genetic contribution)")),
            num(cell(row, hdr, "Times in Pedigree (all generations, = number of paths)")),
        )

    hdr, it = sheet(wb, "Pedigree_Depth_Report")
    depth = {}
    for row in it:
        n = cell(row, hdr, "Animal Name")
        if n:
            depth[n] = num(cell(row, hdr, "Computed Pedigree Depth (generations)"))

    missing_calc = 0
    for n, rec in animals.items():
        f, d = coi.get(n, (None, None))
        rec["coi"] = f if f is not None else 0.0
        g = depth.get(n, d)
        rec["gen"] = int(g) if g is not None else 0
        if n not in coi:
            missing_calc += 1
        fo = found.get(n, {})
        rec["b77"], rec["o77"] = (fo.get("77") or (0.0, 0))
        rec["b43"], rec["o43"] = (fo.get("43") or (0.0, 0))
        for k in ("b77", "b43"):
            rec[k] = rec[k] or 0.0
        for k in ("o77", "o43"):
            rec[k] = int(rec[k] or 0)
    print(f"no row in Calc_Inbreeding: {missing_calc}")

    # --- link parents, keeping unmatched names as text ---------------------
    dangling = 0
    for rec in animals.values():
        for src, dst in (("sRaw", "s"), ("dRaw", "d")):
            v = rec[src]
            if v and v in animals:
                rec[dst] = v
            elif v:
                dangling += 1
    print(f"parent names with no animal row: {dangling}")

    # --- cut cycles --------------------------------------------------------
    WHITE, GREY, BLACK = 0, 1, 2
    colour, removed = {}, []

    def walk(start):
        stack = [(start, iter(("s", "d")))]
        colour[start] = GREY
        while stack:
            node, kids = stack[-1]
            advanced = False
            for key in kids:
                nxt = animals[node].get(key)
                if not nxt:
                    continue
                c = colour.get(nxt, WHITE)
                if c == GREY:
                    removed.append({"animal": node, "parent": nxt, "field": key})
                    animals[node].pop(key, None)
                elif c == WHITE:
                    colour[nxt] = GREY
                    stack.append((nxt, iter(("s", "d"))))
                    advanced = True
                    break
            if not advanced:
                colour[node] = BLACK
                stack.pop()

    for n in order:
        if colour.get(n, WHITE) == WHITE:
            walk(n)
    if removed:
        print(f"cycles cut: {len(removed)}")
        for r in removed[:5]:
            print(f"   {r['animal']} -> {r['parent']} ({r['field']})")

    out = {
        "version": 1,
        "generated": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "count": len(animals),
        "targets": TARGETS,
        "cyclesRemoved": removed,
        "animals": [
            {k: v for k, v in animals[n].items() if v not in ("", 0) or k in ("coi", "b77", "b43", "o77", "o43", "gen")}
            for n in order
        ],
    }
    with open(a.out, "w") as fh:
        json.dump(out, fh, separators=(",", ":"))
    print(f"wrote {a.out}: {len(out['animals'])} animals")


if __name__ == "__main__":
    main()
