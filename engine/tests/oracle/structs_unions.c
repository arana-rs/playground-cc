#include <stddef.h>
#include <stdio.h>

struct Inner {
  char tag;
  int values[2];
};

union Payload {
  int i;
  double d;
  struct Inner in;
};

struct Node {
  char kind;
  struct Inner inner;
  union Payload payload;
  struct Node *next;
};

_Static_assert(_Alignof(struct Inner) == 4, "inner align");
_Static_assert(sizeof(struct Inner) == 12, "inner size");
_Static_assert(offsetof(struct Node, inner.values[1]) == 12, "nested offset");
_Static_assert(sizeof(union Payload) == 16, "union size");

static struct Inner bump_copy(struct Inner copy) {
  copy.tag = 'Z';
  copy.values[0] += 100;
  return copy;
}

int main(void) {
  struct Inner orig = {'A', {10, 20}};
  struct Inner ret = bump_copy(orig);
  printf("orig=%c:%d ret=%c:%d\n", orig.tag, orig.values[0], ret.tag, ret.values[0]);

  struct Node tail = {'T', {'b', {3, 4}}, {99}, NULL};
  struct Node head = {'H', {'a', {1, 2}}, {0}, &tail};
  head.payload.d = 3.5;

  struct Node *p = &head;
  printf("head=%c %d %.1f next=%c %d\n",
         p->kind,
         p->inner.values[1],
         p->payload.d,
         p->next->kind,
         p->next->payload.i);

  struct Node copy = head;
  copy.kind = 'C';
  printf("copy=%c head=%c\n", copy.kind, head.kind);
  printf("sizes=%zu,%zu,%zu offsets=%zu,%zu,%zu\n",
         sizeof(struct Inner),
         sizeof(union Payload),
         sizeof(struct Node),
         offsetof(struct Node, inner),
         offsetof(struct Node, payload),
         offsetof(struct Node, next));
  return 0;
}
