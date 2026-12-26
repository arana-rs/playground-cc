import type { SourceInput } from 'engine';

/** The multi-file program the editor starts with (design/frontend.md#saving-the-code). */
export const STARTER_FILES: readonly SourceInput[] = [
  {
    name: 'main.c',
    text: `#include <stdio.h>
#include "list.h"

int main(void) {
  const char *names[] = { "third", "second", "first" };
  Node *head = NULL;
  for (size_t i = 0; i < ARRAY_LEN(names); i++) {
    head = push_front(head, names[i], (int)(ARRAY_LEN(names) - i) * 10);
  }

  for (const Node *cur = head; cur != NULL; cur = cur->next) {
    printf("%s=%d%s", cur->label, cur->value, cur->next != NULL ? " -> " : "\\n");
  }

  free_list(head);
  return STATUS_OK;
}
`,
  },
  {
    name: 'list.h',
    text: `#ifndef LIST_H
#define LIST_H

#include <stddef.h>

#define ARRAY_LEN(a) (sizeof(a) / sizeof((a)[0]))

enum Status { STATUS_OK = 0 };

typedef struct Node {
  char label[16];
  int value;
  struct Node *next;
} Node;

Node *push_front(Node *head, const char *label, int value);
void free_list(Node *head);

#endif
`,
  },
  {
    name: 'list.c',
    text: `#include <stdlib.h>
#include <string.h>
#include "list.h"

Node *push_front(Node *head, const char *label, int value) {
  Node *node = malloc(sizeof(*node));
  if (node == NULL) return head;
  Node init = { .value = value, .next = head };
  strncpy(init.label, label, sizeof(init.label) - 1);
  *node = init;
  return node;
}

void free_list(Node *head) {
  while (head != NULL) {
    Node *next = head->next;
    free(head);
    head = next;
  }
}
`,
  },
];
