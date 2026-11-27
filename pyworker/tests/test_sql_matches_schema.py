"""
The worker writes its SQL by hand against tables that the web app's Prisma schema owns, so nothing stops a schema
change from breaking a query until that query runs. These tests read every SQL string in the worker and fail when one
names a table, a column or an enum value the schema does not have.

The check reads SQL with regular expressions, not a parser. It follows the way the worker writes SQL: quoted table
names, a short alias after each table, and enum values as text literals.
"""

import ast
import re
from collections import Counter
from dataclasses import dataclass, field
from pathlib import Path
from typing import Dict, Iterable, Iterator, List, Optional, Set, Tuple

import pytest

WORKER_ROOT = Path(__file__).resolve().parents[1]
SOURCE_DIR = WORKER_ROOT / "pyworker"
SCHEMA_PATH = WORKER_ROOT.parent / "web" / "prisma" / "schema.prisma"

_BLOCK = re.compile(
    r"^[ \t]*(model|enum)\s+(\w+)\s*\{(.*?)^[ \t]*\}", re.MULTILINE | re.DOTALL
)
_FIELD = re.compile(r"^(\w+)\s+(\w+)(\[\])?")
_RELATION_NAME = re.compile(r'@relation\(\s*(?:name:\s*)?"(\w+)"')

_STATEMENT = re.compile(r"\b(SELECT|INSERT\s+INTO|UPDATE|DELETE\s+FROM)\b")
_QUOTED_NAME = re.compile(r'"[A-Za-z_]\w*"')
_OWNER = r'(?:"(\w+)"|\b([A-Za-z_]\w*))\.'
# owner."column" or owner.column
_OWNED_COLUMN = re.compile(_OWNER + r'(?:"([A-Za-z_]\w*)"|([a-z_]\w*)\b)')
# "column" with no owner in front
_LONE_COLUMN = re.compile(r'(?<!\.)"([A-Za-z_]\w*)"')
# The word after the table is its alias, unless it is the next keyword of the statement.
_TABLE_REFERENCE = re.compile(
    r'\b(?:FROM|JOIN|UPDATE|INTO|USING)\s+(?:ONLY\s+)?"([A-Za-z_]\w*)"(?:\s+(?:AS\s+)?([a-z_]\w*)\b)?'
)
_RESULT_NAME = re.compile(r'\bAS\s+"([A-Za-z_]\w*)"', re.IGNORECASE)
_VALUES = r"((?:'\w+'\s*,?\s*)+)"
_CAST_TARGET = r'\s*::\s*"(\w+)"'
# column = 'VALUE', column <> 'VALUE', column IN ('A', 'B'). A value with a cast is checked against the cast.
_COMPARISON = re.compile(
    rf'(?:{_OWNER})?(?:"(\w+)"|\b([a-z_]\w*))\s*(?:=|<>|!=|(?:NOT\s+)?IN\s*\()\s*{_VALUES}(?!\s*::)'
)
# 'VALUE'::"Enum" and ARRAY['A', 'B']::"Enum"[]
_CAST = re.compile(rf"(?:ARRAY\s*\[)?{_VALUES}\]?{_CAST_TARGET}")
_LINE_COMMENT = re.compile(r"--[^\n]*")
_TEXT_LITERAL = re.compile(r"'(?:[^']|'')*'")
# Stands for a value an f-string fills in at run time. It reads as SQL and can never pass for a name or a value.
_FILLED_IN = "$1"


@dataclass
class Schema:
    # Table name to its columns, each with the name of its type.
    tables: Dict[str, Dict[str, str]] = field(default_factory=dict)
    # Enum name to its values.
    enums: Dict[str, Set[str]] = field(default_factory=dict)


@dataclass(frozen=True)
class SqlString:
    text: str
    path: str
    line: int


def parse_schema(prisma_schema: str) -> Schema:
    blocks = [
        (kind, name, _body_lines(body))
        for kind, name, body in _BLOCK.findall(prisma_schema)
    ]
    model_names = {name for kind, name, _ in blocks if kind == "model"}
    schema = Schema()
    # (model, target model, relation name) of every list field that points at a model.
    list_relations: Counter[Tuple[str, str, Optional[str]]] = Counter()

    for kind, name, lines in blocks:
        if kind == "enum":
            schema.enums[name] = {line.split()[0] for line in lines}
            continue
        columns: Dict[str, str] = {}
        for line in lines:
            match = _FIELD.match(line)
            if not match:
                continue
            field_name, field_type, is_list = match.groups()
            if field_type not in model_names:
                columns[field_name] = field_type
            elif is_list:
                relation = _RELATION_NAME.search(line)
                list_relations[
                    (name, field_type, relation.group(1) if relation else None)
                ] += 1
        schema.tables[name] = columns

    # Two models that list each other are joined by a table Prisma creates on its own, with the columns A and B.
    for model, target, relation in list_relations:
        # A model that lists itself needs a second list on the other side, or it is a plain parent and children.
        lists_needed = 2 if model == target else 1
        if list_relations[(target, model, relation)] >= lists_needed:
            first, second = sorted((model, target))
            joining_table = f"_{relation or f'{first}To{second}'}"
            schema.tables[joining_table] = {"A": "id", "B": "id"}
    return schema


def _body_lines(body: str) -> List[str]:
    lines = (line.strip() for line in body.splitlines())
    return [line for line in lines if line and not line.startswith(("//", "@@"))]


def sql_strings(source: str, path: str) -> Iterator[SqlString]:
    """Yields the string literals of a Python file that hold SQL. An f-string counts as one string."""
    tree = ast.parse(source)
    docstrings = {
        id(node.body[0].value)
        for node in ast.walk(tree)
        if isinstance(
            node, (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)
        )
        and node.body
        and isinstance(node.body[0], ast.Expr)
    }

    def visit(node: ast.AST) -> Iterator[SqlString]:
        if id(node) in docstrings:
            return
        text = _literal_text(node)
        if text is None:
            for child in ast.iter_child_nodes(node):
                yield from visit(child)
        elif _looks_like_sql(text):
            yield SqlString(text, path, getattr(node, "lineno", 0))

    yield from visit(tree)


def _literal_text(node: ast.AST) -> Optional[str]:
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    if isinstance(node, ast.JoinedStr):
        return "".join(
            part.value
            if isinstance(part, ast.Constant) and isinstance(part.value, str)
            else _FILLED_IN
            for part in node.values
        )
    return None


def _looks_like_sql(text: str) -> bool:
    is_statement = _STATEMENT.search(text) and _QUOTED_NAME.search(text)
    # A condition kept in its own string, to be put into a statement later.
    is_piece = re.search(r'\b\w+\."\w+"', text)
    return bool(is_statement or is_piece)


def find_problems(sql: str, schema: Schema) -> List[str]:
    sql = _LINE_COMMENT.sub("", sql)
    problems: List[str] = []

    # Each name a column can be reached through, with the tables it stands for.
    tables_by_owner: Dict[str, Set[str]] = {}
    for table, alias in _TABLE_REFERENCE.findall(sql):
        if table not in schema.tables:
            problems.append(f'no table "{table}"')
        for owner in filter(None, (table, alias)):
            tables_by_owner.setdefault(owner, set()).add(table)
    referenced = set().union(*tables_by_owner.values()) & schema.tables.keys()

    def tables_of(owner: str) -> Optional[Set[str]]:
        """The tables a column of this owner can be in. None when this string does not say."""
        if owner:
            return tables_by_owner.get(owner)
        return referenced or None

    for values, enum in _CAST.findall(sql):
        if enum not in schema.enums:
            problems.append(f'no enum "{enum}"')
            continue
        problems.extend(_value_problems(values, schema.enums[enum], f'enum "{enum}"'))

    for quoted_owner, bare_owner, quoted, bare, values in _COMPARISON.findall(sql):
        column = quoted or bare
        tables = tables_of(quoted_owner or bare_owner) or schema.tables.keys()
        types = {
            schema.tables[table][column]
            for table in tables
            if column in schema.tables.get(table, {})
        }
        # A column that is text in one of the tables it may belong to can hold any value.
        if types and types <= schema.enums.keys():
            allowed = set().union(*(schema.enums[enum] for enum in types))
            problems.extend(_value_problems(values, allowed, f'"{column}"'))

    # What is left of a text literal could hold quotes that are not identifiers.
    sql = _TEXT_LITERAL.sub("''", sql)

    for quoted_owner, bare_owner, quoted, bare in _OWNED_COLUMN.findall(sql):
        owner = quoted_owner or bare_owner
        tables = tables_of(owner)
        if tables is None and bare:
            # owner.name with an owner from outside this string: it may be a subquery's own column.
            continue
        # Postgres lowercases a name written without quotes.
        column = quoted or bare.lower()
        if not _has_column(column, tables, schema):
            hint = f', write "{bare}" in quotes' if bare and bare != column else ""
            problems.append(f'no column "{column}" in {_names(tables)} ({owner}{hint})')

    accepted = (
        schema.tables.keys()
        | schema.enums.keys()
        | tables_by_owner.keys()
        | set(_RESULT_NAME.findall(sql))
        | set(re.findall(_CAST_TARGET, sql))
    )
    for column in set(_LONE_COLUMN.findall(sql)) - accepted:
        if not _has_column(column, referenced or None, schema):
            problems.append(f'no column "{column}" in {_names(referenced or None)}')
    return sorted(set(problems))


def _has_column(column: str, tables: Optional[Iterable[str]], schema: Schema) -> bool:
    searched = schema.tables.keys() if tables is None else tables
    return any(column in schema.tables.get(table, {}) for table in searched)


def _names(tables: Optional[Iterable[str]]) -> str:
    return "any table" if tables is None else ", ".join(sorted(tables))


def _value_problems(values: str, allowed: Set[str], where: str) -> List[str]:
    return [
        f"no value {value} for {where}"
        for value in re.findall(r"'(\w+)'", values)
        if value not in allowed
    ]


def test_worker_sql_names_only_what_the_schema_has():
    if not SCHEMA_PATH.is_file():
        pytest.skip(f"{SCHEMA_PATH} is not part of this checkout")
    schema = parse_schema(SCHEMA_PATH.read_text())

    checked = 0
    problems: List[str] = []
    for path in sorted(SOURCE_DIR.rglob("*.py")):
        relative_path = str(path.relative_to(WORKER_ROOT))
        for sql in sql_strings(path.read_text(), relative_path):
            checked += 1
            problems.extend(
                f"{sql.path}:{sql.line}: {problem}"
                for problem in find_problems(sql.text, schema)
            )

    assert checked > 50, f"only {checked} SQL strings found: the search is broken"
    assert not problems, "\n" + "\n".join(problems)


_SCHEMA = parse_schema(
    """
    model Service {
      id         Int        @id @default(autoincrement())
      name       String
      status     Status     @default(OPEN)
      // a comment line
      comments   Comment[]
      categories Category[] @relation("ServiceToCategory")

      @@index([name])
    }

    model Comment {
      id        Int       @id
      serviceId Int
      service   Service   @relation(fields: [serviceId], references: [id])
      parentId  Int?
      parent    Comment?  @relation("Replies", fields: [parentId], references: [id])
      replies   Comment[] @relation("Replies")
      related   Comment[] @relation("Related")
      relatedTo Comment[] @relation("Related")
    }

    model Category {
      id       Int       @id
      services Service[] @relation("ServiceToCategory")
    }

    enum Status {
      OPEN
      CLOSED
    }
    """
)


def test_the_schema_is_read_as_tables_columns_and_enum_values():
    assert _SCHEMA.tables["Service"] == {
        "id": "Int",
        "name": "String",
        "status": "Status",
    }
    assert _SCHEMA.tables["Comment"].keys() == {"id", "serviceId", "parentId"}
    assert _SCHEMA.tables["_ServiceToCategory"].keys() == {"A", "B"}
    assert _SCHEMA.tables.keys() == {
        "Service",
        "Comment",
        "Category",
        "_ServiceToCategory",
        "_Related",
    }
    assert _SCHEMA.enums == {"Status": {"OPEN", "CLOSED"}}


def test_sql_that_fits_the_schema_has_no_problems():
    sql = """
        SELECT s."name", s.id, COUNT(c."id") AS "commentCount", totals.amount
        FROM "Service" s
        LEFT JOIN "Comment" c ON c."serviceId" = s."id"
        JOIN "_ServiceToCategory" link ON link."A" = s."id"
        JOIN (SELECT 1 AS amount) totals ON true
        WHERE s."status" = 'OPEN'::"Status" -- "notAColumn" in a comment
          AND s.status IN ('OPEN', 'CLOSED')
          AND s."name" <> 'the "best" one' AND s.name = 'PAUSED'
    """
    assert find_problems(sql, _SCHEMA) == []


def test_a_piece_of_sql_may_use_an_alias_from_the_query_around_it():
    piece = """AND outer_alias."serviceId" = %s AND outer_alias.status = 'OPEN'"""
    assert find_problems(piece, _SCHEMA) == []


@pytest.mark.parametrize(
    "sql, problem",
    [
        ('SELECT "title" FROM "Service"', 'no column "title" in Service'),
        ('SELECT "serviceId" FROM "Service"', 'no column "serviceId" in Service'),
        (
            'SELECT c."name" FROM "Service" s JOIN "Comment" c ON c."serviceId" = s."id"',
            'no column "name" in Comment (c)',
        ),
        ('SELECT s.title FROM "Service" s', 'no column "title" in Service (s)'),
        (
            'SELECT c.serviceId FROM "Comment" c',
            'no column "serviceid" in Comment (c, write "serviceId" in quotes)',
        ),
        ('AND u."title" = %s', 'no column "title" in any table (u)'),
        ('SELECT "id" FROM "Review"', 'no table "Review"'),
        (
            """UPDATE "Service" SET "status" = 'PAUSED'::"Status\"""",
            'no value PAUSED for enum "Status"',
        ),
        (
            """SELECT "id" FROM "Service" WHERE "status" = ANY(ARRAY['OPEN', 'GONE']::"Status"[])""",
            'no value GONE for enum "Status"',
        ),
        ("""SELECT 'OPEN'::"State" FROM "Service\"""", 'no enum "State"'),
        (
            """SELECT s.id FROM "Service" s WHERE s.status = 'PAUSED'""",
            'no value PAUSED for "status"',
        ),
        (
            """UPDATE "Service" SET "name" = %s WHERE "status" NOT IN ('OPEN', 'GONE')""",
            'no value GONE for "status"',
        ),
        ("""AND u.status <> 'GONE'""", 'no value GONE for "status"'),
    ],
)
def test_a_name_the_schema_lacks_is_reported(sql, problem):
    assert find_problems(sql, _SCHEMA) == [problem]


def test_sql_is_found_in_plain_and_f_strings_but_not_in_docstrings():
    source = '''
OPEN_ONLY = """s."status" = 'OPEN'"""

def load(limit, status):
    """SELECT "id" FROM "Docstring" is only prose."""
    query = f"""SELECT "id" FROM "Service" s WHERE {OPEN_ONLY} AND s.status <> '{status}' LIMIT {limit}"""
    run('UPDATE "Comment" SET "serviceId" = %s')
    return "not sql", query
'''
    found = [(sql.text, sql.line) for sql in sql_strings(source, "example.py")]
    assert found == [
        ("""s."status" = 'OPEN'""", 2),
        (
            """SELECT "id" FROM "Service" s WHERE $1 AND s.status <> '$1' LIMIT $1""",
            6,
        ),
        ('UPDATE "Comment" SET "serviceId" = %s', 7),
    ]
    assert all(find_problems(text, _SCHEMA) == [] for text, _ in found)
