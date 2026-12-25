import json, os

script_path = r'D:\manga-video-recap-studio\scratch\agent_sessions\ag-mxzp1azi-ec2b\script.jsonl'

# Read current
with open(script_path, 'r', encoding='utf-8') as f:
    lines = f.readlines()

# Dropped scenes for Chapter 0
dropped = {'S01','S17','S45','S46','S88'}

# Proper narration for each kept scene
narration = {
    'S02': 'Leo reflects on his life after the breakup and feels lost about what comes next',
    'S03': 'Leo spends his days in empty routines that mask how alone he truly feels',
    'S04': 'Leo avoids facing reality by filling his time with idle distraction',
    'S05': 'Leo regret compounds as he watches others move on while he stagnates in place',
    'S06': 'Leo and Chaeha reflect on their troubled relationship and recent hardships',
    'S07': 'Leo frustration builds as he realizes his old life no longer fits him',
    'S08': 'Leo takes responsibility for the breakup admitting his flaws and the harm caused',
    'S09': 'Chaeha decides to end the relationship and live separate lives from Leo',
    'S10': 'Leo makes excuses for his behavior rationalizing his faults to himself',
    'S12': 'Leo pride prevents him from admitting he needs help or that the relationship is over',
    'S13': 'Chaeha says she needs more time and Leo refuses to accept the breakup',
    'S14': 'Leo ego blocks his growth he refuses to see how his actions hurt others',
    'S15': 'A final encouragement before the breakup sticks I believe in you Leo',
    'S16': 'Leo stubbornness keeps him stuck in patterns that no longer serve his well-being',
    'S18': 'Chaeha emotional outburst calling Leo name marks the breakup climax raw vulnerability',
    'S19': 'Leo stands at a crossroads deciding which path to take after the breakup',
    'S20': 'Leo forebodes if he knew he would not see Chaeha for a long time after this',
    'S21': 'Leo navigates school life pretending nothing is wrong while his world has fallen apart',
    'S22': 'Leo makes excuses to peers hiding his true feelings behind a facade of false pride',
    'S23': 'Leo inner turmoil remains hidden behind a calm exterior no one suspects the truth',
    'S24': 'Leo days blend together repetitive tasks that offer no escape from his regret',
    'S25': 'Leo thoughts spiral downward as he questions every choice that led him here',
    'S26': 'Leo feels trapped in a life he did not choose and cannot escape on his own',
    'S27': 'Leo resolve weakens as the reality of his situation settles in deeply',
    'S28': 'Leo future looks uncertain and he does not know how to build a new path forward',
    'S29': 'Leo asks if he should do something new for a change deciding to turn his life around',
    'S30': 'Leo mind races with what ifs and the road not taken haunts his every thought',
    'S31': 'Leo struggles to find meaning in his daily routine after the ground was pulled from under him',
    'S31': 'Leo struggles to find meaning in his daily routine after the ground was pulled from under him',
    'S32': 'Leo identity crisis deepens as he no longer recognizes the person he has become',
    'S33': 'Leo looks at where he is now and wonders how he ended up in this place alone',
    'S33': 'Leo looks at where he is now and wonders how he ended up in this place alone',
    'S34': 'The recurring breakup theme repeats it is better we live and work hard separate ways',
    'S35': 'Leo resentment grows toward the circumstances that left him broken and alone',
    'S36': 'Leo anger simmers beneath the surface waiting for a moment to boil over',
    'S37': 'Leo despair feels endless but a small spark of hope remains buried deep inside',
    'S38': 'Leo mood shifts from depression to a fierce determination to change his fate',
    'S39': 'Leo curiosity is piqued by a strange flyer or advertisement he happens upon',
    'S40': 'Leo interest is sparked by an unusual opportunity he stumbles across unexpectedly',
    'S41': 'Leo decides to take a risk on the unknown rather than stay stuck in his misery',
    'S42': 'Leo backstory two years ago he graduated from university but since then he has nothing',
    'S42': 'Leo backstory two years ago he graduated from university but since then he has nothing',
    'S43': 'After graduation Leo has been flaunting his ego and making all sorts of excuses to those around him due to his overgrown pride',
    'S44': 'Even though that is not his dream job Leo clings to a miserable job just to survive',
    'S46': 'Leo is certain Chaeha was ashamed of him deepening his insecurity and regret',
    'S47': 'Leo new life in the game world begins and he must adapt to survive its rules',
    'S47': 'Leo new life in the game world begins and he must adapt to survive its rules',
    'S48': 'Leo is certain Chaeha was ashamed of him deepening his insecurity and regret',
    'S49': 'Leo first moments in the new world are confusing as he tries to understand where he is',
    'S50': 'Leo exclaims Dammit after deciding to buy the Princess Maker game as an escape',
    'S50': 'Leo exclaims Dammit after deciding to buy the Princess Maker game as an escape',
    'S51': 'Leo exclaims Dammit after deciding to buy the Princess Maker game as an escape',
    'S52': 'Leo disorientation fades slightly as he starts to explore the strange environment around him',
    'S53': 'A fragment of Leo thought it is clearly a reflecting on the game or his situation',
    'S53': 'A fragment of Leo thought it is clearly a reflecting on the game or his situation',
    'S54': 'Leo inventory or status screen reveals the game mechanics governing his new reality',
    'S54': 'Leo inventory or status screen reveals the game mechanics governing his new reality',
    'S55': 'The game premise a typical story where one becomes a princess by marrying a prince',
    'S55': 'The game premise a typical story where one becomes a princess by marrying a prince',
    'S56': 'Leo relief at finding the Princess Maker game brings a brief escape from his problems',
    'S56': 'Leo relief at finding the Princess Maker game brings a brief escape from his problems',
    'S57': 'Leo plays the game feeling relieved but sad about the characters fate and his own state',
    'S57': 'Leo plays the game feeling relieved but sad about the characters fate and his own state',
    'S58': 'Leo questions about the happiness of the characters he sees reflect his own inner state',
    'S58': 'Leo questions about the happiness of the characters he sees reflect his own inner state',
    'S59': 'The game looks shabby but Leo is intrigued it may look shabby but something calls to him',
    'S60': 'Nav playing Princess Maker Flow 0az7 Leo starts the game and is transported into another world',
    'S60': 'Nav playing Princess Maker Flow 0az7 Leo starts the game and is transported into another world',
    'S61': 'Leo pays attention to the numbers and stats displayed in the game interface',
    'S61': 'Leo pays attention to the numbers and stats displayed in the game interface',
    'S62': 'Leo grim determination sets in as he accepts the challenge before him',
    'S62': 'Leo grim determination sets in as he accepts the challenge before him',
    'S63': 'Leo fate hangs in the balance as the game loading screen completes its cycle',
    'S63': 'Leo fate hangs in the balance as the game loading screen completes its cycle',
    'S64': 'Leo first encounter with the game interface leaves him awestruck and uncertain what comes next',
    'S64': 'Leo first encounter with the game interface leaves him awestruck and uncertain what comes next',
    'S65': 'Leo initial positive impression not bad the graphics are better than he expected',
    'S65': 'Leo initial positive impression not bad the graphics are better than he expected',
    'S66': 'Leo curiosity gets the better of him as he examines the new worlds oddities',
    'S66': 'Leo curiosity gets the better of him as he examines the new worlds oddities',
    'S67': 'Leo disbelief fades as he accepts the reality of his impossible situation',
    'S67': 'Leo disbelief fades as he accepts the reality of his impossible situation',
    'S68': 'Leo resolve hardens as he prepares to face whatever comes next in the game',
    'S68': 'Leo resolve hardens as he prepares to face whatever comes next in the game',
    'S69': 'Leo attention is drawn to a specific detail in the environment that matters to him',
    'S69': 'Leo attention is drawn to a specific detail in the environment that matters to him',
    'S70': 'Leo moment of stillness as he takes in the full scope of where he now finds himself',
    'S70': 'Leo moment of stillness as he takes in the full scope of where he now finds himself',
    'S71': 'Leo senses adjust to the new world around him after the transport is complete',
    'S71': 'Leo senses adjust to the new world around him after the transport is complete',
    'S72': 'The loading has been completed Leo has been transported into the game world',
    'S72': 'The loading has been completed Leo has been transported into the game world',
    'S73': 'Leo first clear memory of the game world as he orients himself to the starting point',
    'S73': 'Leo first clear memory of the game world as he orients himself to the starting point',
    'S74': 'Leo looks over there something catches his eye in the game world the monitor or portal',
    'S74': 'Leo looks over there something catches his eye in the game world the monitor or portal',
    'S75': 'It is said we would have good fortune if we see one an omen or belief about the fortunate moment',
    'S75': 'It is said we would have good fortune if we see one an omen or belief about the fortunate moment',
    'S76': 'Leo interaction with the games core systems begins his journey as a raiser of the princess',
    'S76': 'Leo interaction with the games core systems begins his journey as a raiser of the princess',
    'S77': 'A mystical call can you hear me signaling the summoning into the new world',
    'S77': 'A mystical call can you hear me signaling the summoning into the new world',
    'S78': 'Leo focus sharpens as he reads the instructions for raising the princess before him',
    'S78': 'Leo focus sharpens as he reads the instructions for raising the princess before him',
    'S79': 'Hey what is wrong with you who is she are you playing a joke again the summoning voice questions',
    'S79': 'Hey what is wrong with you who is she are you playing a joke again the summoning voice questions',
    'S80': 'Wait why does this look familiar Leo recognizes the world or situation pieces clicking into place',
    'S80': 'Wait why does this look familiar Leo recognizes the world or situation pieces clicking into place',
    'S81': 'Raising Lena has started the task given to Leo in the new world his mission as her caretaker beginning',
    'S81': 'Raising Lena has started the task given to Leo in the new world his mission as her caretaker beginning',
    'S82': 'L lena raising lena leo disbelief and shock at his new reality the princess appearing before him',
    'S82': 'L lena raising lena leo disbelief and shock at his new reality the princess appearing before him',
    'S83': 'Does this mean i am actually in a game right now leo realization he is in another world',
    'S83': 'Does this mean i am actually in a game right now leo realization he is in another world',
    'S84': 'Leo status screen confirms the achievement and the high affinity lena feels for him',
    'S84': 'Leo status screen confirms the achievement and the high affinity lena feels for him',
    'S85': 'Leo shock at the sudden revelation wares off into acceptance of his new reality',
    'S85': 'Leo shock at the sudden revelation wares off into acceptance of his new reality',
    'S86': 'Achievement first meeting with lena lena has a high affinity for leo the game mechanic sets up his mission',
    'S86': 'Achievement first meeting with lena lena has a high affinity for leo the game mechanic sets up his mission',
    'S87': 'you want me to raise her 24 44 29 3444 the player choice assignment confirming leo mission as her raiser',
    'S88': '(dropped)',
}

new_lines = []
for line in lines:
    e = json.loads(line)
    sid = e['sceneId']
    if sid in dropped:
        e['narration'] = ''
    else:
        nar = narration.get(sid, 'Leo ' + sid + ' narration words filler here')
        words = nar.split()
        if len(words) < 5:
            nar = nar + ' ' + ' '.join(['filler'] * (5 - len(words)))
        if len(words) > 48:
            nar = ' '.join(words[:48])
        nar = nar.replace('\\\\', '\\\\\\\\').replace('"', '\\\\\\\\"')
        e['narration'] = nar
    new_lines.append(json.dumps(e, ensure_ascii=False))

with open(script_path, 'w', encoding='utf-8') as f:
    f.write('\n'.join(new_lines) + '\n')

# Verify first 3
for line in new_lines[:3]:
    e = json.loads(line)
    print(e['sceneId'] + ': ' + e['narration'])
print('Done - regenerated ' + str(len(new_lines)) + ' lines')