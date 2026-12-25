import re

src = open(r"D:\manga-video-recap-studio\dist\server.cjs", encoding="utf-8", errors="replace").read()
out = []

start = src.find("function buildLlmChatFn")
if start >= 0:
    end = src.find("\nfunction ", start + 10)
    out.append("=" * 30 + " buildLlmChatFn " + "=" * 30)
    out.append(src[start:end if end > 0 else start + 4000])

nstart = src.find("async function callNVIDIAChat")
if nstart >= 0:
    nend = src.find("\nfunction ", nstart + 10)
    out.append("=" * 30 + " callNVIDIAChat " + "=" * 30)
    out.append(src[nstart:nend if nend > 0 else nstart + 3000])

cstart = src.find("var NVIDIA_FREE_MODELS")
out.append("=" * 30 + " nvidia consts " + "=" * 30)
out.append(src[cstart:cstart + 900])

open(r"D:\manga-video-recap-studio\tools\KokoroVoiceCloner\extracted_block.txt", "w", encoding="utf-8").write("\n".join(out))
print("written", sum(len(o) for o in out), "chars")

