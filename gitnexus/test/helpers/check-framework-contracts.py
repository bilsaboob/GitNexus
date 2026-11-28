"""Optional source-only comparison against Graphify's installed native parser."""

import argparse
import json
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--graphify-source', required=True, type=Path)
parser.add_argument('--temp-root', type=Path)
arguments = parser.parse_args()
sys.path.insert(0, str(arguments.graphify_source.resolve()))
from graphify.extract import extract

fixture_path = Path(__file__).resolve().parents[1] / 'fixtures/framework-semantics/shared-contracts.json'
fixtures = json.loads(fixture_path.read_text(encoding='utf-8'))['cases']

with TemporaryDirectory(prefix='gitnexus-contracts-', dir=arguments.temp_root) as temporary:
    root = Path(temporary)
    paths = []
    for fixture in fixtures:
        path = root / (fixture['name'] + '.tsx')
        path.write_text(fixture['source'], encoding='utf-8')
        paths.append(path)
    result = extract(paths, root=root, cache_root=root, parallel=False, max_workers=1)
    documents = result.get('semantic_evidence', {}).get('documents', {})
    for fixture in fixtures:
        document = documents.get(fixture['name'] + '.tsx', {}).get('result', {})
        facts = document.get('facts', [])
        declarations = {item['key']: item for item in document.get('declarations', [])}
        def target_name(fact):
            target = fact.get('target', {})
            if target.get('kind') == 'declaration':
                return declarations.get(target.get('key'), {}).get('name')
            return target.get('name', target.get('text'))
        for expected in fixture['expected']:
            term = expected.get('graphifyTerm', expected['term'])
            matches = [fact for fact in facts if fact['term'] == term]
            if 'value' in expected:
                matches = [fact for fact in matches if fact.get('value', {}).get('value') == expected['value']]
            if 'target' in expected:
                matches = [fact for fact in matches if target_name(fact) == expected['target']]
            assert matches, json.dumps({'case': fixture['name'], 'missing': expected, 'terms': sorted({fact['term'] for fact in facts})})
        for term in fixture.get('absent', []):
            assert not any(fact['term'] == term for fact in facts), (fixture['name'], term)
        print(json.dumps({'case': fixture['name'], 'engine': 'Graphify active native annotations', 'facts': len(facts), 'checks': len(fixture['expected']) + len(fixture.get('absent', [])), 'passed': True}))
