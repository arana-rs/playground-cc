// Dev-only showcase template toggled from the settings menu (never shown in production or tests).
export const DEV_TOOLS = import.meta.env.DEV && import.meta.env.MODE !== 'test';
export const DEV_TEMPLATE_KEY = 'playground-cc.dev-template';

export function storedDevTemplate(): boolean {
  if (!DEV_TOOLS) return false;
  try {
    return localStorage.getItem(DEV_TEMPLATE_KEY) === '1';
  } catch {
    return false;
  }
}

export function chooseDevTemplate(enabled: boolean): void {
  try {
    if (enabled) localStorage.setItem(DEV_TEMPLATE_KEY, '1');
    else localStorage.removeItem(DEV_TEMPLATE_KEY);
  } catch {
    // Ignore when localStorage is unavailable or full.
  }
}

export const DEV_TEMPLATE = `#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>

enum Mode { MODE_DEMO = 1, MODE_DONE = 2 };

typedef struct Node {
  char tag;
  int value;
  struct Node *next;
} Node;

union Metric {
  int raw;
  double ratio;
};

int total_nodes = 0;

static Node *push_front(Node *head, char tag, int value) {
  static int created = 0;
  Node *node = malloc(sizeof(*node));
  if (node == NULL) return head;
  node->tag = tag;
  node->value = value;
  node->next = head;
  created++;
  total_nodes++;
  return node;
}

static int sum_list(const Node *cur) {
  if (cur == NULL) return 0;
  int rest;
  rest = sum_list(cur->next);
  return cur->value + rest;
}

int main(void) {
  enum Mode mode = MODE_DEMO;
  bool ok = true;
  char newline = '\\n';
  double scale = 1.5;
  const char *title = "list";
  int *cursor = &total_nodes;
  int *empty = NULL;

  int values[3] = { 30, 20, 10 };
  char tags[3] = { 'c', 'b', 'a' };
  union Metric metric = { .ratio = scale };

  Node *head = NULL;
  for (int i = 0; i < 3; i++) {
    head = push_front(head, tags[i], values[i]);
  }

  int *buf = calloc(2, sizeof(int));
  int extra = 0;
  if (buf != NULL) {
    buf[1] = 7;
    extra = buf[1];
  }

  int total = sum_list(head);
  printf("%s:", title);
  for (const Node *cur = head; cur != NULL; cur = cur->next) {
    printf(" %c=%d", cur->tag, cur->value);
  }
  printf(" (sum=%d, extra=%d, nodes=%d, ratio=%.1f)%c",
         total, extra, *cursor, metric.ratio, newline);

  free(buf);
  buf = NULL;
  while (head != NULL) {
    Node *next = head->next;
    free(head);
    head = next;
  }

  mode = MODE_DONE;
  return ok && empty == NULL && mode == MODE_DONE ? 0 : 1;
}
`;
