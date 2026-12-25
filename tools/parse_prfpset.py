"""Extract Premiere Pro audio effect preset chains from an .prfpset file."""
import json
import sys
import xml.etree.ElementTree as ET

PATH = r"C:\Users\Manish Athavar\Downloads\isaacverse voice presets.prfpset"
TARGETS = ["movie trailer voice", "noise remover", "voice enhancer"]


def main():
    tree = ET.parse(PATH)
    root = tree.getroot()
    by_id = {}
    for el in root:
        oid = el.get("ObjectID")
        if oid:
            by_id[oid] = el

    # find named tree items
    found = {}
    for el in root:
        if el.tag == "TreeItem":
            name_el = el.find("./TreeItemBase/Name")
            if name_el is not None and (name_el.text or "").strip() in TARGETS:
                data_ref = el.find("./TreeItemBase/Data")
                found[name_el.text.strip()] = data_ref.get("ObjectRef") if data_ref is not None else None

    out = {}
    for name in TARGETS:
        ref = found.get(name)
        if not ref:
            out[name] = {"error": "not found"}
            continue
        preset_item = by_id.get(ref)
        chain = []
        for fp_ref_el in preset_item.findall("./FilterPresets/FilterPreset"):
            fp = by_id.get(fp_ref_el.get("ObjectRef"))
            if fp is None:
                continue
            comp_ref = fp.find("./Component")
            comp = by_id.get(comp_ref.get("ObjectRef")) if comp_ref is not None else None
            if comp is None:
                continue
            for ac in comp.findall("./AudioComponent/Component"):
                disp = ac.findtext("./DisplayName") or "?"
                bypass = ac.findtext("./Bypass")
                params = []
                for p in ac.findall("./Params/Param"):
                    p_el = by_id.get(p.get("ObjectRef"))
                    if p_el is None:
                        continue
                    pname = p_el.findtext("./Name") or "?"
                    cur = p_el.findtext("./CurrentValue")
                    start = p_el.findtext("./StartKeyframe")
                    units = p_el.findtext("./UnitsString") or ""
                    val = cur if cur is not None else (start.split(",")[1] if start and "," in start else None)
                    params.append({"name": pname, "value": val, "units": units})
                chain.append({"effect": disp, "bypass": bypass, "params": params})
        out[name] = chain

    print(json.dumps(out, indent=2))


if __name__ == "__main__":
    main()
