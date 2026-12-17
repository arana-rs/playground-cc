#include <stdio.h>
#include <stdlib.h>

typedef struct Node {
  int value;
  struct Node *next;
} Node;

static Node *push_front(Node *head, int value) {
  Node *n = malloc(sizeof(*n));
  if (n == NULL) return head;
  n->value = value;
  n->next = head;
  return n;
}

static Node *push_back(Node *head, int value) {
  Node *n = malloc(sizeof(*n));
  if (n == NULL) return head;
  n->value = value;
  n->next = NULL;
  if (head == NULL) return n;
  Node *cur = head;
  while (cur->next != NULL) cur = cur->next;
  cur->next = n;
  return head;
}

static Node *remove_value(Node *head, int target) {
  while (head != NULL && head->value == target) {
    Node *dead = head;
    head = head->next;
    free(dead);
  }
  Node *cur = head;
  while (cur != NULL && cur->next != NULL) {
    if (cur->next->value == target) {
      Node *dead = cur->next;
      cur->next = dead->next;
      free(dead);
    } else {
      cur = cur->next;
    }
  }
  return head;
}

static Node *reverse_list(Node *head) {
  Node *prev = NULL;
  Node *cur = head;
  while (cur != NULL) {
    Node *next = cur->next;
    cur->next = prev;
    prev = cur;
    cur = next;
  }
  return prev;
}

static void print_list(const char *label, const Node *head) {
  printf("%s:", label);
  for (const Node *cur = head; cur != NULL; cur = cur->next) {
    printf(" %d", cur->value);
  }
  putchar('\n');
}

int main(void) {
  Node *head = NULL;
  for (int i = 1; i <= 4; i++) head = push_back(head, i * 10);
  head = push_front(head, 5);
  print_list("init", head);

  head = remove_value(head, 30);
  head = remove_value(head, 5);
  print_list("filtered", head);

  head = reverse_list(head);
  print_list("reversed", head);

  while (head != NULL) {
    Node *next = head->next;
    free(head);
    head = next;
  }
  return 0;
}
