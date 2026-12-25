import json
with open('D:/manga-video-recap-studio/scratch/agent_sessions/ag-mxzp1b18-f4db/decisions.json') as f:
    d = json.load(f)

# Remove beats entries for dropped scene IDs
dropped = ['S01','S11','S25','S26','S27','S38','S44','S45','S82','S84','S86']
d['beats'] = [b for b in d['beats'] if b['sceneId'] not in dropped]

with open('D:/manga-video-recap-studio/scratch/agent_sessions/ag-mxzp1b18-f4db/decisions.json', 'w') as f:
    json.dump(d, f, indent=2, ensure_ascii=False)
print('Removed beats for dropped scenes. Remaining beats:', len(d['beats']))
