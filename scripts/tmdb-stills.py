"""Refresh One Piece episode stills. Run with TMDB_API_KEY in the environment."""
import json
import os
import re
from pathlib import Path
from urllib.request import urlopen

catalog = Path(__file__).resolve().parents[1] / 'data.json'


def tmdb(path=''):
    url = f'https://api.themoviedb.org/3/tv/37854{path}?api_key={os.environ["TMDB_API_KEY"]}'
    with urlopen(url, timeout=30) as response:
        return json.load(response)


# TMDB uses absolute anime episode numbers, independent of One Pace arc numbering.
stills = {}
for season in tmdb()['seasons']:
    number = season['season_number']
    if number:
        for episode in tmdb(f'/season/{number}')['episodes']:
            if episode['still_path']:
                stills[episode['episode_number']] = episode['still_path']

raw = catalog.read_bytes().decode('utf-8-sig')
data = json.loads(raw)
episodes = []
# Romance Dawn 1 adapts a special, while cut 2 covers the barrel scene.
# Pin two distinct stills from anime episode 1 across catalog refreshes.
romance_dawn = {
    1: '/jQFsHzYKQDxvIpX42PqszYUmpn5.jpg',
    2: '/5Fckt5k6Nmfgi9DL6kCd4mGRSie.jpg',
}
for arc in data['arcs']:
    for ep in arc['episodes']:
        episodes.append(ep)
        if arc['season'] == 1 and ep['ep'] in romance_dawn:
            ep['still'] = romance_dawn[ep['ep']]
            continue
        ep.pop('still', None)
        # Ignore annotated flashbacks and specials. Never substitute a later episode.
        first = re.search(r'(?:^|,)\s*(\d+)(?:\s*[-–]\s*\d+)?\s*(?=,|$)', ep['anime'] or '')
        if first and int(first[1]) in stills:
            ep['still'] = stills[int(first[1])]
        elif ep['url']:
            raise ValueError(f"No still for playable episode {ep['title']}")

# Preserve the catalog's existing formatting and line endings.
rows = iter(episodes)
indent = re.search(r'(?m)^( +)"ep":', raw)[1]


def replace(match):
    ep = next(rows)
    line = match['line']
    if 'still' in ep:
        line += match['newline'] + indent + '"still":  ' + json.dumps(ep['still']) + ','
    return line + match['newline']


updated = re.sub(r'(?m)^(?P<line>' + indent + r'"anime": *[^\r\n]+,)(?P<newline>\r?\n)(?: *"still": *[^\r\n]+,\r?\n)?',
                 replace, raw)
assert next(rows, None) is None and json.loads(updated) == data
catalog.write_bytes(updated.encode('utf-8-sig'))
print(sum('still' in ep for ep in episodes), 'of', len(episodes), 'episode rows with stills')
