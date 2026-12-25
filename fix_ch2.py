import json
with open('D:/manga-video-recap-studio/scratch/agent_sessions/ag-mxzpl7ke-f36d/script.jsonl') as f:
    lines = f.readlines()
dropped = ['S03', 'S07', 'S15', 'S16', 'S17', 'S27', 'S29', 'S35', 'S38', 'S40', 'S44', 'S45', 'S50', 'S51', 'S69', 'S73', 'S74', 'S76', 'S78', 'S79', 'S82', 'S83', 'S84', 'S94', 'S95', 'S97', 'S99', 'S106', 'S108', 'S111', 'S113', 'S115', 'S117']
for line in lines:
    e = json.loads(line)
    if e['sceneId'] in dropped and e['narration'] != '':
        e['narration'] = ''
with open('D:/manga-video-recap-studio/scratch/agent_sessions/ag-mxzpl7ke-f36d/script.jsonl', 'w') as f:
    f.write('\n'.join(lines))
print('Fixed dropped scenes')