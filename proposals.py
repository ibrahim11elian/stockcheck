import json
import re
from csv_preview import MAX_ROWS, MAX_QUANTITY, validate_row
from history import CompatibilityError


def validated_proposal(encoded):
    try:
        stored = json.loads(encoded)
        if not isinstance(stored, dict) or not re.fullmatch(r'[0-9a-f]{64}', stored.get('source_sha256', '')):
            raise ValueError('Missing original source fingerprint')
        changes = stored.get('changes')
        if not isinstance(changes, list) or not 1 <= len(changes) <= MAX_ROWS:
            raise ValueError('Invalid row count')
        skus = set()
        for change in changes:
            validate_change(change)
            if change['sku'] in skus:
                raise ValueError('Duplicate stored SKU')
            skus.add(change['sku'])
        return stored
    except (ValueError, TypeError, KeyError) as error:
        raise CompatibilityError('Unsupported stored proposal. Re-upload the original CSV; no records were changed.') from error


def validate_change(change):
    if not isinstance(change, dict) or type(change.get('after')) is not int:
        raise ValueError('Invalid target')
    if not isinstance(change.get('sku'), str) or validate_row(0, [change['sku'], str(change['after'])])['errors']:
        raise ValueError('Invalid SKU or target')
    before, identity, version = change['before'], change['identity'], change['version']
    if identity is None:
        if before is not None or version is not None or change['kind'] != 'new':
            raise ValueError('Invalid absent precondition')
    else:
        if not isinstance(identity, str) or not identity or type(version) is not int or version < 1:
            raise ValueError('Invalid identity/version')
        if type(before) is not int or not 0 <= before <= MAX_QUANTITY:
            raise ValueError('Invalid before quantity')
        if change['kind'] != ('unchanged' if before == change['after'] else 'changed'):
            raise ValueError('Invalid change kind')


def schema_version(db):
    version = db.execute('PRAGMA user_version').fetchone()[0]
    if version not in (0, 1):
        raise CompatibilityError('Unsupported database schema version. Original database preserved.')
    return version


def migrate_refresh_lineage(db):
    version = schema_version(db)
    columns = {row[1] for row in db.execute('PRAGMA table_info(proposals)')}
    if version == 0:
        if 'refreshed_from' in columns:
            raise CompatibilityError('Unversioned refresh schema is unsupported. Original database preserved.')
        db.execute('ALTER TABLE proposals ADD COLUMN refreshed_from TEXT')
        db.execute('CREATE UNIQUE INDEX proposals_refresh_parent ON proposals(refreshed_from)')
        db.execute('PRAGMA user_version = 1')
    else:
        indexes = [row for row in db.execute('PRAGMA index_list(proposals)') if row[1] == 'proposals_refresh_parent']
        indexed = [row[2] for row in db.execute('PRAGMA index_info(proposals_refresh_parent)')]
        if 'refreshed_from' not in columns or not indexes or not indexes[0][2] or indexes[0][4] or indexed != ['refreshed_from']:
            raise CompatibilityError('Refresh schema is incomplete. Original database preserved.')
