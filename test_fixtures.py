import csv
import unittest
from pathlib import Path


class FixtureTests(unittest.TestCase):
    def fixture(self, name):
        with (Path(__file__).parent / 'fixtures' / name).open(encoding='utf-8', newline='') as stream:
            return list(csv.DictReader(stream))

    def test_synthetic_baseline_and_update(self):
        baseline = {r['sku']: int(r['quantity']) for r in self.fixture('baseline.csv')}
        self.assertEqual(baseline, {'WIDGET': 10, 'STEADY': 5})
        self.assertEqual(self.fixture('update.csv'), [
            {'sku': 'WIDGET', 'quantity': '14'}, {'sku': 'NEW-SKU', 'quantity': '3'},
            {'sku': 'STEADY', 'quantity': '5'}])

    def test_duplicate_fixture_readability_only(self):
        skus = [r['sku'] for r in self.fixture('duplicates.csv')]
        self.assertEqual(skus.count('WIDGET'), 3)
        self.assertEqual(skus.count('OTHER'), 2)
