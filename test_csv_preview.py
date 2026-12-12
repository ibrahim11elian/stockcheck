import unittest
from csv_preview import parse_csv


class CsvTests(unittest.TestCase):
    def test_bom_quotes_zero_and_case(self):
        rows, errors = parse_csv(b'\xef\xbb\xbfsku,quantity\r\n"A,B",0\r\na,2\r\nA,3\r\n')
        self.assertEqual(errors, [])
        self.assertEqual([(r['sku'], r['quantity']) for r in rows], [('A,B', 0), ('a', 2), ('A', 3)])

    def test_all_duplicates_including_invalid_quantity(self):
        rows, errors = parse_csv(b'sku,quantity\nA,1\nA,no\nA,3\n')
        self.assertTrue(errors)
        self.assertTrue(all(any('Duplicate' in e for e in r['errors']) for r in rows))

    def test_invalid_inputs(self):
        for content in [b'', b'sku,quantity\n', b'SKU,quantity\nA,2', b'sku,quantity\n\n', b'sku,quantity\nA,-1', b'sku,quantity\nA,1.0', b'sku,quantity\nA,1000001', b'sku,quantity\n A,1', b'sku,quantity\n"A,1', b'\xff', b'x' * 65537, b'sku,quantity\n' + b'A,1\n' * 501]:
            with self.subTest(content=content[:40]):
                self.assertTrue(parse_csv(content)[1])


class PreviewTests(unittest.TestCase):
    def test_exact_before_after(self):
        from csv_preview import preview_rows
        rows, errors = parse_csv(b'sku,quantity\nA,0\na,2\nB,5')
        self.assertFalse(errors)
        inventory = {'A': {'id': 1, 'version': 2, 'quantity': 10}, 'B': {'id': 2, 'version': 1, 'quantity': 5}}
        preview = preview_rows(rows, inventory)
        self.assertEqual([(r['kind'], r['before'], r['after']) for r in preview], [('changed', 10, 0), ('new', None, 2), ('unchanged', 5, 5)])


class BoundaryTests(unittest.TestCase):
    def test_distinct_row_boundaries(self):
        content = b'sku,quantity\n' + b''.join(f'S{i},1\n'.encode() for i in range(500))
        self.assertFalse(parse_csv(content)[1])
        self.assertIn('Maximum 500', parse_csv(content + b'EXTRA,1\n')[1][0])

    def test_syntax_and_duplicate_field_count(self):
        self.assertIn('CSV syntax error', parse_csv(b'sku,quantity\n"A,1')[1][0])
        rows, errors = parse_csv(b'sku,quantity\nA,1,x\nA,2')
        self.assertTrue(all(any('Duplicate' in e for e in r['errors']) for r in rows))
        from csv_preview import preview_rows
        self.assertEqual(preview_rows(rows, {}), [])

    def test_fixture_duplicates(self):
        from pathlib import Path
        rows, errors = parse_csv((Path(__file__).parent / 'fixtures/duplicates.csv').read_bytes())
        self.assertEqual(len(errors), 5)
        self.assertEqual([r['row'] for r in rows if r['errors']], [2, 4, 5, 6, 7])

    def test_maximum_bytes_and_blank_lines(self):
        from csv_preview import blank_line_count
        prefix = b'sku,quantity\nA,1000000\n'
        content = prefix + b'\n' * (65536 - len(prefix))
        self.assertFalse(parse_csv(content)[1])
        self.assertTrue(parse_csv(content + b'\n')[1])
        self.assertEqual(blank_line_count(b'sku,quantity\n\nA,0\n'), 1)
        self.assertEqual(parse_csv(b'sku,quantity\n\nA,0\n')[0][0]['row'], 3)
        self.assertTrue(parse_csv(b'sku,quantity\n ,1')[1])

class RowNumberTests(unittest.TestCase):
    def test_multiline_record_start(self):
        rows, errors = parse_csv(b'sku,quantity\n"A\nB",1\nC,2')
        self.assertEqual(rows[0]['row'], 2)
        self.assertEqual(rows[1]['row'], 4)
        self.assertTrue(errors)

if __name__ == '__main__':
    unittest.main()
