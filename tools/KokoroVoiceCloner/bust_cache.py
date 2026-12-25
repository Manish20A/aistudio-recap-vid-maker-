import re

p = "audition-filters.html"
s = open(p, encoding="utf-8").read()
s2 = re.sub(r'(src="outputs/[^"]+?)(")', lambda m: m.group(1) + "?v=4" + m.group(2), s)
open(p, "w", encoding="utf-8").write(s2)
print("srcs busted:", s2.count("?v=4"))
