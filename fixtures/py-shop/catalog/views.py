from .models import Category, Product


def product_list():
    return list(Product.objects.filter(active=True))


def add_category(title):
    return Category.objects.create(title=title)


def rename_products():
    from django.db import connection

    with connection.cursor() as cursor:
        cursor.execute("UPDATE products SET name = UPPER(name)")


def archive(item):
    item.save()
